import type { MongoCollectionName } from '../collections.ts';
import { redactMigrationText } from './config.ts';
import type { CheckpointStatus, MigrationCheckpoint } from './types.ts';

/**
 * Deterministic Checkpoint Model & Resume Logic (Phase 5B).
 * Strictly local / in-memory — never writes to Production or MongoDB Atlas.
 */

export function createBatchCheckpoint(params: {
  migrationId: string;
  sourceTable: string;
  destinationCollection: MongoCollectionName;
  batchNumber: number;
  startKey: number | string | null;
  endKey: number | string | null;
  processedCount: number;
  successCount: number;
  failureCount: number;
  status: CheckpointStatus;
  startedAt?: Date;
  completedAt?: Date | null;
  error?: unknown;
}): MigrationCheckpoint {
  const startedAt = (params.startedAt ?? new Date()).toISOString();
  const completedAt =
    params.completedAt === null
      ? null
      : (params.completedAt ?? (params.status === 'completed' || params.status === 'failed' ? new Date() : null))?.toISOString() ?? null;

  const checkpointKey =
    params.endKey !== null && params.endKey !== undefined
      ? `${params.sourceTable}:b${params.batchNumber}:k${params.endKey}`
      : `${params.sourceTable}:b${params.batchNumber}`;

  return {
    migrationId: params.migrationId,
    sourceTable: params.sourceTable,
    destinationCollection: params.destinationCollection,
    batchNumber: params.batchNumber,
    startKey: params.startKey,
    endKey: params.endKey,
    processedCount: params.processedCount,
    successCount: params.successCount,
    failureCount: params.failureCount,
    checkpoint: checkpointKey,
    startedAt,
    completedAt,
    status: params.status,
    redactedErrorSummary: params.error ? redactMigrationText(params.error).slice(0, 300) : null,
  };
}

export class InMemoryCheckpointStore {
  private readonly items = new Map<string, MigrationCheckpoint>();

  private key(cp: Pick<MigrationCheckpoint, 'migrationId' | 'sourceTable' | 'batchNumber'>): string {
    return `${cp.migrationId}::${cp.sourceTable}::${cp.batchNumber}`;
  }

  save(cp: MigrationCheckpoint): void {
    this.items.set(this.key(cp), { ...cp });
  }

  list(migrationId: string, sourceTable?: string): MigrationCheckpoint[] {
    const out: MigrationCheckpoint[] = [];
    for (const cp of this.items.values()) {
      if (cp.migrationId !== migrationId) continue;
      if (sourceTable && cp.sourceTable !== sourceTable) continue;
      out.push({ ...cp });
    }
    return out.sort((a, b) =>
      a.sourceTable === b.sourceTable
        ? a.batchNumber - b.batchNumber
        : a.sourceTable.localeCompare(b.sourceTable)
    );
  }

  getLastCompleted(migrationId: string, sourceTable: string): MigrationCheckpoint | null {
    const completed = this.list(migrationId, sourceTable).filter((c) => c.status === 'completed');
    return completed.length > 0 ? completed[completed.length - 1] : null;
  }
}

export interface ResumePlan {
  migrationId: string;
  sourceTable: string;
  completedBatches: number[];
  resumeAfterBatch: number;
  resumeAfterKey: number | string | null;
  failedBatchesToRetry: number[];
}

export function computeResumePlan(
  migrationId: string,
  sourceTable: string,
  checkpoints: MigrationCheckpoint[]
): ResumePlan {
  const scoped = checkpoints
    .filter((c) => c.migrationId === migrationId && c.sourceTable === sourceTable)
    .sort((a, b) => a.batchNumber - b.batchNumber);

  const completed = scoped.filter((c) => c.status === 'completed');
  const failed = scoped.filter((c) => c.status === 'failed');

  const lastCompleted = completed.length > 0 ? completed[completed.length - 1] : null;
  const completedSet = new Set(completed.map((c) => c.batchNumber));

  return {
    migrationId,
    sourceTable,
    completedBatches: Array.from(completedSet).sort((a, b) => a - b),
    resumeAfterBatch: lastCompleted ? lastCompleted.batchNumber : 0,
    resumeAfterKey: lastCompleted ? lastCompleted.endKey : null,
    failedBatchesToRetry: failed
      .map((c) => c.batchNumber)
      .filter((b) => !completedSet.has(b)),
  };
}
