import { redactMigrationText } from './config.ts';
import type { CheckpointStatus, MigrationLedgerEntry } from './types.ts';

/**
 * Migration Ledger (Phase 5B).
 * Tracks batch outcomes, prevents duplicate execution, and detects conflicting runs.
 * Stores NO secrets and NO unnecessary PII.
 */

export class MigrationLedgerConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationLedgerConflictError';
  }
}

export class InMemoryMigrationLedger {
  private readonly entries = new Map<string, MigrationLedgerEntry>();
  private readonly runFingerprints = new Map<string, string>();

  recordBatch(entry: Omit<MigrationLedgerEntry, 'recordedAt' | 'redactedSummary'> & { summary: string }): {
    recorded: boolean;
    duplicateSkipped: boolean;
    entry: MigrationLedgerEntry;
  } {
    const existingFingerprint = this.runFingerprints.get(entry.migrationId);
    if (existingFingerprint && existingFingerprint !== entry.runFingerprint) {
      throw new MigrationLedgerConflictError(
        `Conflicting run fingerprint for migrationId="${entry.migrationId}". Refusing mixed-source execution.`
      );
    }
    this.runFingerprints.set(entry.migrationId, entry.runFingerprint);

    const existing = this.entries.get(entry.idempotencyKey);
    if (existing && existing.status === 'completed') {
      return {
        recorded: false,
        duplicateSkipped: true,
        entry: { ...existing },
      };
    }

    const stored: MigrationLedgerEntry = {
      migrationId: entry.migrationId,
      runFingerprint: entry.runFingerprint,
      sourceTable: entry.sourceTable,
      destinationCollection: entry.destinationCollection,
      batchNumber: entry.batchNumber,
      idempotencyKey: entry.idempotencyKey,
      status: entry.status,
      recordCount: entry.recordCount,
      recordedAt: new Date().toISOString(),
      redactedSummary: redactMigrationText(entry.summary).slice(0, 240),
    };
    this.entries.set(entry.idempotencyKey, stored);
    return {
      recorded: true,
      duplicateSkipped: false,
      entry: { ...stored },
    };
  }

  hasCompletedBatch(idempotencyKey: string): boolean {
    return this.entries.get(idempotencyKey)?.status === 'completed';
  }

  getEntries(migrationId?: string): MigrationLedgerEntry[] {
    const out: MigrationLedgerEntry[] = [];
    for (const e of this.entries.values()) {
      if (migrationId && e.migrationId !== migrationId) continue;
      out.push({ ...e });
    }
    return out;
  }

  getStatusCounts(migrationId: string): Record<CheckpointStatus, number> {
    const counts: Record<CheckpointStatus, number> = {
      pending: 0,
      in_progress: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
    };
    for (const e of this.entries.values()) {
      if (e.migrationId !== migrationId) continue;
      counts[e.status] += 1;
    }
    return counts;
  }
}

export function buildBatchIdempotencyKey(
  migrationId: string,
  sourceTable: string,
  batchNumber: number
): string {
  return `${migrationId}:${sourceTable}:batch:${batchNumber}`;
}
