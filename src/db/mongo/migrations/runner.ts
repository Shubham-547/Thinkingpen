import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BSON, type AnyBulkWriteOperation, type Db } from 'mongodb';
import { MONGO_COLLECTIONS, type MongoCollectionName } from '../collections.ts';
import { validateMongoUri } from '../config.ts';
import {
  buildBatchIdempotencyKey,
  InMemoryMigrationLedger,
  MigrationLedgerConflictError,
} from './ledger.ts';
import {
  createBatchCheckpoint,
  InMemoryCheckpointStore,
} from './checkpoints.ts';
import {
  assertMigrationAllowed,
  KNOWN_PROD_PG_DB_ID,
  redactMigrationText,
} from './config.ts';
import { PG_TO_MONGO_MAPPINGS } from './mapping.ts';
import { checkOfflineUniqueConstraints } from './preflight.ts';
import { reconcileMigrationDatasets } from './reconciliation.ts';
import { EXPECTED_STAGING_MONGO_DB, MONGO_MAX_BSON_BYTES } from './staging.ts';
import { transformRowForCollection } from './transformers.ts';
import type {
  MigrationCheckpoint,
  MigrationDataset,
  MigrationLedgerEntry,
  ReconciliationReport,
  TableMappingSpec,
} from './types.ts';

/**
 * Dependency-Aware, Gated, Resumable MongoDB Migration Engine (Phase 5D Preparation).
 *
 * - Topologically orders all 45 PostgreSQL tables respecting FK dependencies.
 * - Orders self-referential comment rows so parents always precede replies.
 * - Strictly fail-closed: refuses Production MongoDB targets, runtime DB URL reuse,
 *   unverified/incomplete snapshots, non-postgres backend flags, placeholder URIs,
 *   duplicate IDs, unique-key collisions, orphan FKs, oversized BSON docs, and
 *   invalid financial transformations.
 * - Uses durable checkpoints, run-fingerprint-locked ledger, idempotent bulk upserts,
 *   `$max` counter initialization, and exact integer-paise post-load reconciliation.
 * - Never prints credentials, URIs, or raw PII.
 * - `executeLiveMigrationDisabled()` remains hard-blocked for unapproved CLI calls.
 */

const BACKEND_FLAGS = [
  'DB_AUTH_BACKEND',
  'DB_CATALOG_BACKEND',
  'DB_CONTENT_BACKEND',
  'DB_SEARCH_BACKEND',
  'DB_COMMUNITY_BACKEND',
  'DB_ADMIN_BACKEND',
  'DB_FINANCE_BACKEND',
  'DB_ANALYTICS_BACKEND',
  'DB_DISCOVERY_BACKEND',
  'DB_MONITORING_BACKEND',
] as const;

export function buildExecutionOrder(
  mappings: readonly TableMappingSpec[] = PG_TO_MONGO_MAPPINGS
): string[] {
  const byName = new Map(mappings.map((m) => [m.pgTable, m]));
  const sortedByPriority = [...mappings].sort((a, b) => a.priority - b.priority);

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const order: string[] = [];

  function visit(tableName: string) {
    if (visited.has(tableName)) return;
    if (visiting.has(tableName)) {
      throw new Error(`Circular dependency detected involving table "${tableName}".`);
    }
    const spec = byName.get(tableName);
    if (!spec) return;

    visiting.add(tableName);
    for (const dep of spec.dependsOn) {
      if (dep === tableName) continue; // Self-referential FK handled at row ordering level
      visit(dep);
    }
    visiting.delete(tableName);
    visited.add(tableName);
    order.push(tableName);
  }

  for (const spec of sortedByPriority) {
    visit(spec.pgTable);
  }
  return order;
}

/**
 * Orders self-referential comment rows so parent comments always come before replies.
 * Returns both ordered rows and IDs of rows whose parentId references a missing comment.
 */
export function orderCommentsParentsBeforeReplies<T extends Record<string, unknown>>(
  rows: T[],
  idField = 'id',
  parentField = 'parentId'
): { ordered: T[]; orphanReplyIds: Array<number | string>; cycleIds: Array<number | string> } {
  const byId = new Map<number | string, T>();
  for (const row of rows) {
    const id = row[idField];
    if (typeof id === 'number' || typeof id === 'string') {
      byId.set(id, row);
    }
  }

  const ordered: T[] = [];
  const emitted = new Set<number | string>();
  const visiting = new Set<number | string>();
  const orphanReplyIds: Array<number | string> = [];
  const cycleIds: Array<number | string> = [];

  function emit(row: T) {
    const id = row[idField];
    if (typeof id !== 'number' && typeof id !== 'string') {
      ordered.push(row);
      return;
    }
    if (emitted.has(id)) return;
    if (visiting.has(id)) {
      cycleIds.push(id);
      return;
    }

    visiting.add(id);
    const parentId = row[parentField];
    if (parentId !== null && parentId !== undefined) {
      if (typeof parentId === 'number' || typeof parentId === 'string') {
        const parent = byId.get(parentId);
        if (!parent) {
          orphanReplyIds.push(id);
        } else {
          emit(parent);
        }
      }
    }
    visiting.delete(id);

    if (!emitted.has(id)) {
      emitted.add(id);
      ordered.push(row);
    }
  }

  for (const row of rows) {
    emit(row);
  }
  return { ordered, orphanReplyIds, cycleIds };
}

export function computeExpectedCounterFloor(
  rows: Array<Record<string, unknown>>,
  idField = 'id'
): number {
  let maxId = 0;
  for (const row of rows) {
    const v = row[idField];
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > maxId) {
      maxId = v;
    }
  }
  return maxId;
}

export function computeBsonDocumentBytes(doc: Record<string, unknown>): number {
  try {
    return BSON.calculateObjectSize(doc);
  } catch {
    return Buffer.byteLength(JSON.stringify(doc), 'utf8');
  }
}

export function computeRunFingerprint(dataset: MigrationDataset, targetDbName: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(`target:${targetDbName}\n`);
  for (const m of PG_TO_MONGO_MAPPINGS) {
    const rows = dataset.tables[m.pgTable] ?? [];
    hash.update(`${m.pgTable}:${rows.length}:`);
    for (const r of rows) {
      hash.update(String(r[m.idField] ?? ''));
      hash.update(',');
    }
    hash.update('\n');
  }
  return hash.digest('hex');
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export interface CheckpointStoreLike {
  save(cp: MigrationCheckpoint): void;
  list(migrationId: string, sourceTable?: string): MigrationCheckpoint[];
}

export interface MigrationLedgerLike {
  recordBatch(entry: Omit<MigrationLedgerEntry, 'recordedAt' | 'redactedSummary'> & { summary: string }): {
    recorded: boolean;
    duplicateSkipped: boolean;
    entry: MigrationLedgerEntry;
  };
  hasCompletedBatch(idempotencyKey: string): boolean;
  getEntries(migrationId?: string): MigrationLedgerEntry[];
}

/**
 * Durable file-backed checkpoint store with atomic writes (temp + rename).
 */
export class FileCheckpointStore implements CheckpointStoreLike {
  private readonly filePath: string;
  private readonly inner = new InMemoryCheckpointStore();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    if (fs.existsSync(this.filePath)) {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as MigrationCheckpoint[];
      if (Array.isArray(parsed)) {
        for (const cp of parsed) this.inner.save(cp);
      }
    }
  }

  private getAll(): MigrationCheckpoint[] {
    const raw = fs.existsSync(this.filePath)
      ? (JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as MigrationCheckpoint[])
      : [];
    return Array.isArray(raw) ? raw : [];
  }

  save(cp: MigrationCheckpoint): void {
    this.inner.save(cp);
    const all = this.getAll().filter(
      (item) =>
        !(
          item.migrationId === cp.migrationId &&
          item.sourceTable === cp.sourceTable &&
          item.batchNumber === cp.batchNumber
        )
    );
    all.push({ ...cp });
    writeJsonAtomic(this.filePath, all);
  }

  list(migrationId: string, sourceTable?: string): MigrationCheckpoint[] {
    return this.inner.list(migrationId, sourceTable);
  }
}

/**
 * Durable file-backed migration ledger with atomic writes and run-fingerprint locking.
 */
export class FileMigrationLedger implements MigrationLedgerLike {
  private readonly filePath: string;
  private readonly inner = new InMemoryMigrationLedger();
  private readonly fingerprints = new Map<string, string>();
  private readonly entries = new Map<string, MigrationLedgerEntry>();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    if (fs.existsSync(this.filePath)) {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as {
        fingerprints?: Record<string, string>;
        entries?: MigrationLedgerEntry[];
      };
      for (const [k, v] of Object.entries(parsed.fingerprints ?? {})) {
        this.fingerprints.set(k, v);
      }
      for (const e of parsed.entries ?? []) {
        this.entries.set(e.idempotencyKey, e);
        this.inner.recordBatch({
          migrationId: e.migrationId,
          runFingerprint: e.runFingerprint,
          sourceTable: e.sourceTable,
          destinationCollection: e.destinationCollection,
          batchNumber: e.batchNumber,
          idempotencyKey: e.idempotencyKey,
          status: e.status,
          recordCount: e.recordCount,
          summary: e.redactedSummary,
        });
      }
    }
  }

  recordBatch(entry: Omit<MigrationLedgerEntry, 'recordedAt' | 'redactedSummary'> & { summary: string }) {
    const existingFp = this.fingerprints.get(entry.migrationId);
    if (existingFp && existingFp !== entry.runFingerprint) {
      throw new MigrationLedgerConflictError(
        `Conflicting run fingerprint for migrationId="${entry.migrationId}". Refusing mixed-source execution.`
      );
    }
    const res = this.inner.recordBatch(entry);
    this.fingerprints.set(entry.migrationId, entry.runFingerprint);
    this.entries.set(entry.idempotencyKey, res.entry);
    writeJsonAtomic(this.filePath, {
      fingerprints: Object.fromEntries(this.fingerprints.entries()),
      entries: Array.from(this.entries.values()),
    });
    return res;
  }

  hasCompletedBatch(idempotencyKey: string): boolean {
    return this.inner.hasCompletedBatch(idempotencyKey);
  }

  getEntries(migrationId?: string): MigrationLedgerEntry[] {
    return this.inner.getEntries(migrationId);
  }
}

export class MigrationGateError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(redactMigrationText(message));
    this.name = 'MigrationGateError';
    this.code = code;
  }
}

export interface StagingMigrationEngineOptions {
  migrationId: string;
  env: NodeJS.ProcessEnv;
  targetDb: Db;
  sourceDataset: MigrationDataset;
  sourceKind: 'verified-snapshot-file' | 'staging-postgres-ro';
  sourcePgUrl?: string;
  snapshotVerified: boolean;
  explicitStagingMigrationApproval: boolean;
  batchSize?: number;
  checkpointStore?: CheckpointStoreLike;
  ledger?: MigrationLedgerLike;
  simulateFailure?: (info: { table: string; batchNumber: number }) => Error | null;
}

export interface StagingMigrationEngineResult {
  status: 'COMPLETED' | 'FAILED';
  migrationId: string;
  runFingerprint: string;
  targetDatabase: string;
  executionOrder: string[];
  batchSize: number;
  tablesProcessed: number;
  totalSourceRows: number;
  totalDocumentsUpserted: number;
  totalBatchesCompleted: number;
  totalBatchesSkippedOnResume: number;
  countersUpdated: Record<string, number>;
  reconciliation: ReconciliationReport | null;
  error: string | null;
  startedAtUtc: string;
  completedAtUtc: string;
}

function assertStagingEngineSafetyGates(options: StagingMigrationEngineOptions): void {
  if (!options.explicitStagingMigrationApproval) {
    throw new MigrationGateError(
      'APPROVAL_REQUIRED',
      'Explicit staging migration approval (explicitStagingMigrationApproval=true) is required.'
    );
  }
  if (!options.snapshotVerified) {
    throw new MigrationGateError(
      'UNVERIFIED_SNAPSHOT',
      'Source snapshot must be verified (checksum + 45-table completeness) before running migration.'
    );
  }

  const env = options.env;
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  const monitoringEnv = String(env.MONITORING_ENV || '').trim().toLowerCase();
  const renderFlag = String(env.RENDER || '').trim().toLowerCase();

  if (nodeEnv === 'production' || nodeEnv === 'prod' || nodeEnv === 'live') {
    throw new MigrationGateError('PRODUCTION_BLOCKED', `Refusing migration under NODE_ENV="${nodeEnv}".`);
  }
  if (monitoringEnv === 'production' || monitoringEnv === 'prod') {
    throw new MigrationGateError('PRODUCTION_BLOCKED', `Refusing migration under MONITORING_ENV="${monitoringEnv}".`);
  }
  if (renderFlag === 'true') {
    throw new MigrationGateError('PRODUCTION_BLOCKED', 'Refusing migration when RENDER=true.');
  }

  const nonPgFlags = BACKEND_FLAGS.filter((k) => {
    const v = String(env[k] || '').trim().toLowerCase();
    return v !== '' && v !== 'postgres' && v !== 'pg';
  });
  if (nonPgFlags.length > 0) {
    throw new MigrationGateError(
      'BACKEND_FLAG_NOT_POSTGRES',
      `Refusing migration while application backend flag(s) are not postgres: ${nonPgFlags.join(', ')}`
    );
  }

  const targetUri = String(env.MIGRATION_TARGET_MONGO_URI || '').trim();
  const targetDbName = String(env.MIGRATION_TARGET_MONGO_DB || '').trim();
  const runtimeMongoUri = String(env.MONGODB_URI || '').trim();
  const runtimeMongoDb = String(env.MONGODB_DB_NAME || '').trim().toLowerCase();
  const runtimePgUrl = String(env.DATABASE_URL || '').trim();

  if (!targetUri || !targetDbName) {
    throw new MigrationGateError(
      'MISSING_CREDENTIALS',
      'Dedicated MIGRATION_TARGET_MONGO_URI and MIGRATION_TARGET_MONGO_DB are required (refusing runtime fallback).'
    );
  }
  if (/STAGING_MONGODB_URI|<|>/i.test(targetUri)) {
    throw new MigrationGateError(
      'INVALID_TARGET_URI',
      'MIGRATION_TARGET_MONGO_URI still contains a placeholder value.'
    );
  }
  const uriCheck = validateMongoUri(targetUri);
  if (!uriCheck.valid) {
    throw new MigrationGateError('INVALID_TARGET_URI', uriCheck.reason || 'Invalid staging MongoDB URI.');
  }
  if (runtimeMongoUri && targetUri === runtimeMongoUri) {
    throw new MigrationGateError(
      'RUNTIME_URI_REUSE',
      'MIGRATION_TARGET_MONGO_URI matches runtime MONGODB_URI; refusing execution.'
    );
  }
  if (runtimeMongoDb && targetDbName.toLowerCase() === runtimeMongoDb) {
    throw new MigrationGateError(
      'RUNTIME_DB_REUSE',
      'MIGRATION_TARGET_MONGO_DB matches runtime MONGODB_DB_NAME; refusing execution.'
    );
  }
  if (targetDbName !== EXPECTED_STAGING_MONGO_DB) {
    throw new MigrationGateError(
      'WRONG_TARGET_DB',
      `Target database "${targetDbName}" must equal exact staging database "${EXPECTED_STAGING_MONGO_DB}".`
    );
  }
  if (options.targetDb.databaseName !== EXPECTED_STAGING_MONGO_DB) {
    throw new MigrationGateError(
      'WRONG_TARGET_DB',
      `Connected Db handle "${options.targetDb.databaseName}" must equal exact staging database "${EXPECTED_STAGING_MONGO_DB}".`
    );
  }

  if (options.sourceKind === 'staging-postgres-ro') {
    const srcPg = String(options.sourcePgUrl ?? env.MIGRATION_SOURCE_PG_URL ?? '').trim();
    if (!srcPg) {
      throw new MigrationGateError(
        'MISSING_SOURCE_PG',
        'Dedicated MIGRATION_SOURCE_PG_URL is required (refusing runtime DATABASE_URL fallback).'
      );
    }
    if (runtimePgUrl && srcPg === runtimePgUrl) {
      throw new MigrationGateError(
        'RUNTIME_URI_REUSE',
        'MIGRATION_SOURCE_PG_URL matches runtime DATABASE_URL; refusing execution.'
      );
    }
    if (srcPg.includes(KNOWN_PROD_PG_DB_ID) || /\bprod(?:uction)?\b|\blive\b/i.test(srcPg)) {
      throw new MigrationGateError(
        'PRODUCTION_SOURCE_BLOCKED',
        'Production PostgreSQL source is blocked inside staging migration runner; use an approved read-only snapshot export instead.'
      );
    }
  }
}

function validateAndTransformDataset(sourceDataset: MigrationDataset): {
  transformedByTable: Map<string, Array<Record<string, unknown>>>;
  transformedDataset: MigrationDataset;
} {
  const expectedTables = new Set(PG_TO_MONGO_MAPPINGS.map((m) => m.pgTable));
  const missingTables = PG_TO_MONGO_MAPPINGS
    .map((m) => m.pgTable)
    .filter((t) => !Object.prototype.hasOwnProperty.call(sourceDataset.tables, t));
  if (missingTables.length > 0) {
    throw new MigrationGateError(
      'INCOMPLETE_SNAPSHOT',
      `Snapshot is missing ${missingTables.length} required table(s): ${missingTables.join(', ')}`
    );
  }

  const unexpectedTables = Object.keys(sourceDataset.tables).filter((t) => !expectedTables.has(t));
  if (unexpectedTables.length > 0) {
    throw new MigrationGateError(
      'UNEXPECTED_TABLES',
      `Snapshot contains unexpected unmapped table(s): ${unexpectedTables.join(', ')}`
    );
  }

  const transformedByTable = new Map<string, Array<Record<string, unknown>>>();
  const idSetsByTable = new Map<string, Set<number | string>>();
  const executionOrder = buildExecutionOrder(PG_TO_MONGO_MAPPINGS);
  const mappingByTable = new Map(PG_TO_MONGO_MAPPINGS.map((m) => [m.pgTable, m]));

  for (const tableName of executionOrder) {
    const mapping = mappingByTable.get(tableName)!;
    const rawRows = sourceDataset.tables[tableName] ?? [];
    const seenIds = new Set<number | string>();
    const docs: Array<Record<string, unknown>> = [];

    for (let i = 0; i < rawRows.length; i += 1) {
      const tr = transformRowForCollection(mapping, rawRows[i]);
      if (!tr.ok || !tr.document) {
        const firstErr = tr.issues.find((x) => x.severity === 'error');
        throw new MigrationGateError(
          'TRANSFORM_ERROR',
          `Transform failed for table "${tableName}" row index ${i}: ${firstErr?.code || 'ERROR'} — ${firstErr?.message || 'invalid row'}`
        );
      }
      const doc = tr.document;
      const id = doc[mapping.idField];
      if (typeof id === 'number' || typeof id === 'string') {
        if (seenIds.has(id)) {
          throw new MigrationGateError(
            'DUPLICATE_PRIMARY_ID',
            `Duplicate primary ID detected in table "${tableName}".`
          );
        }
        seenIds.add(id);
      }

      const bsonBytes = computeBsonDocumentBytes(doc);
      if (bsonBytes >= MONGO_MAX_BSON_BYTES) {
        throw new MigrationGateError(
          'BSON_LIMIT_EXCEEDED',
          `Document in "${tableName}" (id=${String(id ?? 'unknown')}) is ${bsonBytes} bytes, exceeding MongoDB 16 MiB limit.`
        );
      }
      docs.push(doc);
    }

    const uniqueConflicts = checkOfflineUniqueConstraints(mapping, docs);
    if (uniqueConflicts.length > 0) {
      const c = uniqueConflicts[0];
      throw new MigrationGateError(
        'UNIQUE_KEY_CONFLICT',
        `Unique key collision in "${tableName}" (${c.indexName}): ${c.duplicateGroupCount} duplicate group(s), ${c.emptyStringCount} empty string(s).`
      );
    }

    if (mapping.requiresParentBeforeChildOrdering) {
      const ordered = orderCommentsParentsBeforeReplies(docs, mapping.idField, 'parentId');
      if (ordered.cycleIds.length > 0) {
        throw new MigrationGateError(
          'COMMENT_CYCLE',
          `Self-referential cycle detected in "${tableName}" (${ordered.cycleIds.length} row(s)).`
        );
      }
      if (ordered.orphanReplyIds.length > 0) {
        throw new MigrationGateError(
          'ORPHAN_FK',
          `Orphan reply parentId detected in "${tableName}" (${ordered.orphanReplyIds.length} row(s)).`
        );
      }
      transformedByTable.set(tableName, ordered.ordered);
    } else {
      transformedByTable.set(tableName, docs);
    }
    idSetsByTable.set(tableName, seenIds);
  }

  // Foreign key / orphan validation across all 45 tables
  for (const mapping of PG_TO_MONGO_MAPPINGS) {
    const docs = transformedByTable.get(mapping.pgTable) ?? [];
    for (const fk of mapping.foreignKeys) {
      const targetIds = idSetsByTable.get(fk.targetTable) ?? new Set<number | string>();
      for (const doc of docs) {
        const val = doc[fk.field];
        if (val === null || val === undefined) {
          if (!fk.nullable) {
            throw new MigrationGateError(
              'ORPHAN_FK',
              `Null non-nullable FK "${mapping.pgTable}.${fk.field}".`
            );
          }
          continue;
        }
        if ((typeof val === 'number' || typeof val === 'string') && !targetIds.has(val)) {
          throw new MigrationGateError(
            'ORPHAN_FK',
            `Orphan FK "${mapping.pgTable}.${fk.field}" referencing missing "${fk.targetTable}.${fk.targetField}".`
          );
        }
      }
    }
  }

  const transformedDataset: MigrationDataset = {
    tables: Object.fromEntries(transformedByTable.entries()),
  };
  return { transformedByTable, transformedDataset };
}

/**
 * Runs the properly gated, resumable, idempotent migration engine strictly against
 * an isolated staging MongoDB database (`scholarpress_staging`).
 * Never prints secrets, URIs, or raw row PII.
 */
export async function runGatedStagingMigration(
  options: StagingMigrationEngineOptions
): Promise<StagingMigrationEngineResult> {
  const startedAtUtc = new Date().toISOString();
  const executionOrder = buildExecutionOrder(PG_TO_MONGO_MAPPINGS);
  const batchSize = Math.max(1, Math.min(5_000, Math.floor(options.batchSize ?? 500)));
  const checkpointStore = options.checkpointStore ?? new InMemoryCheckpointStore();
  const ledger = options.ledger ?? new InMemoryMigrationLedger();
  const runFingerprint = computeRunFingerprint(options.sourceDataset, options.targetDb.databaseName || '');
  const countersUpdated: Record<string, number> = {};

  let tablesProcessed = 0;
  let totalSourceRows = 0;
  let totalDocumentsUpserted = 0;
  let totalBatchesCompleted = 0;
  let totalBatchesSkippedOnResume = 0;

  try {
    // 1. Strict fail-closed safety gates
    assertStagingEngineSafetyGates(options);

    // 2. Full pre-write validation, exact transformation, BSON size, uniqueness, comment order, FK checks
    const { transformedByTable, transformedDataset } = validateAndTransformDataset(options.sourceDataset);
    const mappingByTable = new Map(PG_TO_MONGO_MAPPINGS.map((m) => [m.pgTable, m]));

    // 3. Batch-by-batch idempotent bulk upserts in topological order
    const countersCol = options.targetDb.collection<{ _id: string; seq: number }>(MONGO_COLLECTIONS.counters);

    for (const tableName of executionOrder) {
      const mapping = mappingByTable.get(tableName)!;
      const docs = transformedByTable.get(tableName) ?? [];
      totalSourceRows += docs.length;
      const collection = options.targetDb.collection<Record<string, unknown>>(mapping.mongoCollection as MongoCollectionName);

      if (docs.length > 0) {
        const totalBatches = Math.ceil(docs.length / batchSize);
        for (let batchIdx = 0; batchIdx < totalBatches; batchIdx += 1) {
          const batchNumber = batchIdx + 1;
          const slice = docs.slice(batchIdx * batchSize, (batchIdx + 1) * batchSize);
          const idempotencyKey = buildBatchIdempotencyKey(options.migrationId, tableName, batchNumber);
          const startKey = (slice[0]?.[mapping.idField] as number | string | null | undefined) ?? null;
          const endKey = (slice[slice.length - 1]?.[mapping.idField] as number | string | null | undefined) ?? null;

          if (ledger.hasCompletedBatch(idempotencyKey)) {
            totalBatchesSkippedOnResume += 1;
            continue;
          }

          const startedAt = new Date();
          checkpointStore.save(
            createBatchCheckpoint({
              migrationId: options.migrationId,
              sourceTable: tableName,
              destinationCollection: mapping.mongoCollection,
              batchNumber,
              startKey,
              endKey,
              processedCount: 0,
              successCount: 0,
              failureCount: 0,
              status: 'in_progress',
              startedAt,
            })
          );

          try {
            const injectedFailure = options.simulateFailure?.({ table: tableName, batchNumber });
            if (injectedFailure) throw injectedFailure;

            const ops: AnyBulkWriteOperation<Record<string, unknown>>[] = slice.map((doc) => ({
              replaceOne: {
                filter: { [mapping.idField]: doc[mapping.idField] },
                replacement: doc,
                upsert: true,
              },
            }));

            await collection.bulkWrite(ops, { ordered: true });

            ledger.recordBatch({
              migrationId: options.migrationId,
              runFingerprint,
              sourceTable: tableName,
              destinationCollection: mapping.mongoCollection,
              batchNumber,
              idempotencyKey,
              status: 'completed',
              recordCount: slice.length,
              summary: `Upserted ${slice.length} doc(s) for ${tableName} batch ${batchNumber}.`,
            });

            checkpointStore.save(
              createBatchCheckpoint({
                migrationId: options.migrationId,
                sourceTable: tableName,
                destinationCollection: mapping.mongoCollection,
                batchNumber,
                startKey,
                endKey,
                processedCount: slice.length,
                successCount: slice.length,
                failureCount: 0,
                status: 'completed',
                startedAt,
              })
            );

            totalDocumentsUpserted += slice.length;
            totalBatchesCompleted += 1;
          } catch (batchErr) {
            const safeMsg = redactMigrationText(batchErr);
            checkpointStore.save(
              createBatchCheckpoint({
                migrationId: options.migrationId,
                sourceTable: tableName,
                destinationCollection: mapping.mongoCollection,
                batchNumber,
                startKey,
                endKey,
                processedCount: slice.length,
                successCount: 0,
                failureCount: slice.length,
                status: 'failed',
                startedAt,
                error: safeMsg,
              })
            );
            // Re-throw conflict errors untouched; wrap others with redacted message
            if (batchErr instanceof MigrationLedgerConflictError) {
              throw batchErr;
            }
            ledger.recordBatch({
              migrationId: options.migrationId,
              runFingerprint,
              sourceTable: tableName,
              destinationCollection: mapping.mongoCollection,
              batchNumber,
              idempotencyKey,
              status: 'failed',
              recordCount: slice.length,
              summary: `Failed batch ${batchNumber} for ${tableName}: ${safeMsg}`,
            });
            throw new Error(`Batch ${batchNumber} failed for "${tableName}": ${safeMsg}`);
          }
        }
      }

      // 4. Initialize counter floor strictly >= MAX(id)
      if (mapping.usesSequenceCounter) {
        const floor = computeExpectedCounterFloor(docs, mapping.idField);
        if (floor > 0) {
          await countersCol.updateOne(
            { _id: mapping.mongoCollection },
            { $max: { seq: floor } },
            { upsert: true }
          );
          countersUpdated[mapping.mongoCollection] = floor;
        }
      }

      tablesProcessed += 1;
    }

    // 5. Post-load reconciliation (counts, IDs, FKs, unique keys, soft deletes, exact integer-paise financial totals)
    const destTables: Record<string, Array<Record<string, unknown>>> = {};
    for (const tableName of executionOrder) {
      const mapping = mappingByTable.get(tableName)!;
      const collection = options.targetDb.collection<Record<string, unknown>>(mapping.mongoCollection as MongoCollectionName);
      destTables[tableName] = await collection.find({}, { projection: { _id: 0 } }).toArray();
    }

    const reconciliation = reconcileMigrationDatasets(transformedDataset, { tables: destTables });
    if (reconciliation.overallStatus !== 'PASS') {
      return {
        status: 'FAILED',
        migrationId: options.migrationId,
        runFingerprint,
        targetDatabase: options.targetDb.databaseName,
        executionOrder,
        batchSize,
        tablesProcessed,
        totalSourceRows,
        totalDocumentsUpserted,
        totalBatchesCompleted,
        totalBatchesSkippedOnResume,
        countersUpdated,
        reconciliation,
        error: 'Post-migration reconciliation failed; check table statuses and financialDiffs.',
        startedAtUtc,
        completedAtUtc: new Date().toISOString(),
      };
    }

    return {
      status: 'COMPLETED',
      migrationId: options.migrationId,
      runFingerprint,
      targetDatabase: options.targetDb.databaseName,
      executionOrder,
      batchSize,
      tablesProcessed,
      totalSourceRows,
      totalDocumentsUpserted,
      totalBatchesCompleted,
      totalBatchesSkippedOnResume,
      countersUpdated,
      reconciliation,
      error: null,
      startedAtUtc,
      completedAtUtc: new Date().toISOString(),
    };
  } catch (err) {
    return {
      status: 'FAILED',
      migrationId: options.migrationId,
      runFingerprint,
      targetDatabase: options.targetDb.databaseName,
      executionOrder,
      batchSize,
      tablesProcessed,
      totalSourceRows,
      totalDocumentsUpserted,
      totalBatchesCompleted,
      totalBatchesSkippedOnResume,
      countersUpdated,
      reconciliation: null,
      error: redactMigrationText(err),
      startedAtUtc,
      completedAtUtc: new Date().toISOString(),
    };
  }
}

/**
 * Disabled live migration execution stub.
 * Refuses to write to any database via unapproved CLI invocation.
 */
export async function executeLiveMigrationDisabled(options?: {
  env?: NodeJS.ProcessEnv;
  sourcePgUrl?: string;
  targetMongoUri?: string;
  targetMongoDbName?: string;
}): Promise<never> {
  assertMigrationAllowed({
    ...options,
    targetMode: 'live-write',
  });
  throw new Error('Live migration execution is disabled.');
}
