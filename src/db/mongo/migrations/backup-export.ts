import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KNOWN_PROD_PG_DB_ID, redactMigrationText } from './config.ts';
import { PG_TO_MONGO_MAPPINGS } from './mapping.ts';
import { validateSourceSnapshotFile } from './snapshot.ts';
import type { MigrationDataset, MigrationStatusVerdict } from './types.ts';

/**
 * Production PostgreSQL Read-Only Backup & Manifest Preparation.
 *
 * - Strictly READ-ONLY. Never executes INSERT, UPDATE, DELETE, ALTER, DROP, or TRUNCATE.
 * - Requires explicit operator confirmation and dedicated read-only credential.
 * - Never falls back to runtime DATABASE_URL.
 * - Never logs passwords, URIs, or raw row PII.
 * - Never writes dumps into Git-tracked source directories.
 */

export interface BackupTableRowCount {
  pgTable: string;
  mongoCollection: string;
  rowCount: number;
  maxId: number | null;
}

export interface BackupSequenceInfo {
  sequenceName: string;
  tableName: string;
  lastValue: number | null;
  isCalled: boolean | null;
}

export interface BackupManifest {
  manifestVersion: '1.0';
  createdAtUtc: string;
  databaseTimezone: string;
  postgresVersion: string;
  schemaVersion: string;
  sourceKind: 'pg_dump_custom' | 'repeatable_read_json_snapshot';
  fileName: string;
  fileSizeBytes: number;
  sha256: string;
  exportComplete: boolean;
  readOnlyTransactionUsed: boolean;
  isolationLevel: string | null;
  expectedTableCount: number;
  exportedTableCount: number;
  missingTables: string[];
  unexpectedTables: string[];
  totalRowCount: number;
  tableRowCounts: BackupTableRowCount[];
  sequences: BackupSequenceInfo[];
  redacted: true;
}

export interface BackupVerificationReport {
  status: MigrationStatusVerdict;
  checksumVerified: boolean;
  fileExists: boolean;
  all45TablesPresent: boolean;
  noUnexpectedTables: boolean;
  exportComplete: boolean;
  manifestReadable: boolean;
  issues: string[];
  expectedTableCount: number;
  presentTableCount: number;
  totalRowCount: number;
  checkedAtUtc: string;
}

export function computeFileSha256(filePath: string): { sha256: string; sizeBytes: number } {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return { sha256: hash.digest('hex'), sizeBytes: buf.byteLength };
}

export function assertReadOnlySqlStatement(sqlText: string): void {
  const stripped = sqlText.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
  const forbidden = /\b(INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE|GRANT|REVOKE|COPY\s+.*\s+FROM|VACUUM|REINDEX|CLUSTER|CALL|DO)\b/i;
  if (forbidden.test(stripped)) {
    throw new Error('Refusing non-read-only SQL statement inside backup export helper.');
  }
  if (!/^(SELECT|SHOW|BEGIN|COMMIT|ROLLBACK|WITH)\b/i.test(stripped)) {
    throw new Error('Only SELECT/SHOW/WITH/transaction-control statements are permitted.');
  }
}

export function buildExact45TableCountSql(): string {
  const parts = PG_TO_MONGO_MAPPINGS.map(
    (m) => `SELECT '${m.pgTable}' AS table_name, COUNT(*)::bigint AS row_count, COALESCE(MAX(id), 0)::bigint AS max_id FROM "${m.pgTable}"`
  );
  return `${parts.join('\nUNION ALL\n')}\nORDER BY table_name;`;
}

export function buildSequenceMetadataSql(): string {
  return [
    'SELECT',
    '  schemaname,',
    '  sequencename,',
    '  last_value',
    'FROM pg_sequences',
    "WHERE schemaname = 'public'",
    'ORDER BY sequencename;',
  ].join('\n');
}

export function buildBackupManifest(params: {
  snapshotFilePath: string;
  postgresVersion: string;
  schemaVersion: string;
  databaseTimezone: string;
  dataset: MigrationDataset;
  sequences?: BackupSequenceInfo[];
  sourceKind?: 'pg_dump_custom' | 'repeatable_read_json_snapshot';
  isolationLevel?: string | null;
  readOnlyTransactionUsed?: boolean;
  exportComplete?: boolean;
  createdAtUtc?: string;
}): BackupManifest {
  const { sha256, sizeBytes } = computeFileSha256(params.snapshotFilePath);
  const expectedNames = new Set(PG_TO_MONGO_MAPPINGS.map((m) => m.pgTable));
  const actualNames = Object.keys(params.dataset.tables ?? {});

  const missingTables = PG_TO_MONGO_MAPPINGS
    .map((m) => m.pgTable)
    .filter((t) => !Object.prototype.hasOwnProperty.call(params.dataset.tables ?? {}, t));
  const unexpectedTables = actualNames.filter((t) => !expectedNames.has(t));

  let totalRowCount = 0;
  const tableRowCounts: BackupTableRowCount[] = PG_TO_MONGO_MAPPINGS.map((m) => {
    const rows = params.dataset.tables?.[m.pgTable] ?? [];
    totalRowCount += rows.length;
    let maxId: number | null = null;
    for (const row of rows) {
      const id = row[m.idField];
      if (typeof id === 'number' && Number.isSafeInteger(id)) {
        maxId = maxId === null ? id : Math.max(maxId, id);
      }
    }
    return {
      pgTable: m.pgTable,
      mongoCollection: m.mongoCollection,
      rowCount: rows.length,
      maxId,
    };
  });

  return {
    manifestVersion: '1.0',
    createdAtUtc: params.createdAtUtc ?? new Date().toISOString(),
    databaseTimezone: params.databaseTimezone,
    postgresVersion: params.postgresVersion,
    schemaVersion: params.schemaVersion,
    sourceKind: params.sourceKind ?? 'repeatable_read_json_snapshot',
    fileName: path.basename(params.snapshotFilePath),
    fileSizeBytes: sizeBytes,
    sha256,
    exportComplete: Boolean(params.exportComplete ?? true) && missingTables.length === 0,
    readOnlyTransactionUsed: Boolean(params.readOnlyTransactionUsed ?? true),
    isolationLevel: params.isolationLevel ?? 'REPEATABLE READ',
    expectedTableCount: PG_TO_MONGO_MAPPINGS.length,
    exportedTableCount: PG_TO_MONGO_MAPPINGS.length - missingTables.length,
    missingTables,
    unexpectedTables,
    totalRowCount,
    tableRowCounts,
    sequences: params.sequences ?? [],
    redacted: true,
  };
}

export function writeBackupManifestAndChecksum(params: {
  snapshotFilePath: string;
  manifest: BackupManifest;
}): { manifestPath: string; checksumPath: string } {
  const dir = path.dirname(params.snapshotFilePath);
  const base = path.basename(params.snapshotFilePath);
  const manifestPath = path.join(dir, `${base}.manifest.json`);
  const checksumPath = path.join(dir, `${base}.sha256`);

  fs.writeFileSync(manifestPath, `${JSON.stringify(params.manifest, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.writeFileSync(checksumPath, `${params.manifest.sha256}  ${base}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  return { manifestPath, checksumPath };
}

export function verifyBackupBundle(params: {
  snapshotFilePath: string;
  manifestFilePath: string;
  checksumFilePath?: string;
}): BackupVerificationReport {
  const issues: string[] = [];
  const checkedAtUtc = new Date().toISOString();

  if (!fs.existsSync(params.snapshotFilePath)) {
    return {
      status: 'BLOCKER',
      checksumVerified: false,
      fileExists: false,
      all45TablesPresent: false,
      noUnexpectedTables: false,
      exportComplete: false,
      manifestReadable: false,
      issues: ['Snapshot file does not exist.'],
      expectedTableCount: PG_TO_MONGO_MAPPINGS.length,
      presentTableCount: 0,
      totalRowCount: 0,
      checkedAtUtc,
    };
  }

  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(params.manifestFilePath, 'utf8')) as BackupManifest;
  } catch (err) {
    return {
      status: 'BLOCKER',
      checksumVerified: false,
      fileExists: true,
      all45TablesPresent: false,
      noUnexpectedTables: false,
      exportComplete: false,
      manifestReadable: false,
      issues: [`Manifest could not be parsed: ${redactMigrationText(err)}`],
      expectedTableCount: PG_TO_MONGO_MAPPINGS.length,
      presentTableCount: 0,
      totalRowCount: 0,
      checkedAtUtc,
    };
  }

  const actualHash = computeFileSha256(params.snapshotFilePath);
  let checksumVerified = actualHash.sha256.toLowerCase() === String(manifest.sha256 || '').toLowerCase();
  if (!checksumVerified) {
    issues.push('Snapshot SHA-256 does not match manifest sha256.');
  }
  if (actualHash.sizeBytes !== manifest.fileSizeBytes) {
    checksumVerified = false;
    issues.push('Snapshot byte size does not match manifest fileSizeBytes.');
  }

  if (params.checksumFilePath) {
    if (!fs.existsSync(params.checksumFilePath)) {
      checksumVerified = false;
      issues.push('Checksum file does not exist.');
    } else {
      const expectedLine = fs.readFileSync(params.checksumFilePath, 'utf8').trim().split(/\s+/)[0]?.toLowerCase();
      if (expectedLine !== actualHash.sha256.toLowerCase()) {
        checksumVerified = false;
        issues.push('Snapshot SHA-256 does not match .sha256 checksum file.');
      }
    }
  }

  const all45TablesPresent =
    manifest.expectedTableCount === PG_TO_MONGO_MAPPINGS.length &&
    manifest.exportedTableCount === PG_TO_MONGO_MAPPINGS.length &&
    Array.isArray(manifest.missingTables) &&
    manifest.missingTables.length === 0;
  if (!all45TablesPresent) {
    issues.push(`Incomplete table coverage: expected ${PG_TO_MONGO_MAPPINGS.length}, exported ${manifest.exportedTableCount}.`);
  }

  const noUnexpectedTables =
    Array.isArray(manifest.unexpectedTables) && manifest.unexpectedTables.length === 0;
  if (!noUnexpectedTables) {
    issues.push(`Unexpected table(s) in manifest: ${manifest.unexpectedTables.join(', ')}`);
  }

  const exportComplete = Boolean(manifest.exportComplete);
  if (!exportComplete) {
    issues.push('Manifest marks exportComplete=false.');
  }

  // Deep snapshot validation when JSON snapshot format is used
  let snapshotValid = true;
  if (manifest.sourceKind === 'repeatable_read_json_snapshot') {
    const snap = validateSourceSnapshotFile({
      filePath: params.snapshotFilePath,
      expectedSha256: manifest.sha256,
    });
    if (snap.status === 'BLOCKER') {
      snapshotValid = false;
      issues.push(...snap.blockers.map((b) => redactMigrationText(b)));
    }
  }

  const status: MigrationStatusVerdict =
    checksumVerified && all45TablesPresent && noUnexpectedTables && exportComplete && snapshotValid
      ? 'PASS'
      : 'BLOCKER';

  return {
    status,
    checksumVerified,
    fileExists: true,
    all45TablesPresent,
    noUnexpectedTables,
    exportComplete,
    manifestReadable: true,
    issues,
    expectedTableCount: PG_TO_MONGO_MAPPINGS.length,
    presentTableCount: manifest.exportedTableCount,
    totalRowCount: manifest.totalRowCount,
    checkedAtUtc,
  };
}

export interface ReadOnlyPgClientLike {
  query(sqlText: string): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/**
 * Exports all 45 PostgreSQL tables inside a single REPEATABLE READ READ ONLY
 * transaction, validates completeness, and writes snapshot + manifest + SHA-256
 * to a restricted local directory (mode 0600).
 *
 * Strictly refuses execution without explicit operator confirmation and
 * dedicated read-only credential flags.
 */
export async function exportConsistentReadOnlySnapshot(options: {
  client: ReadOnlyPgClientLike;
  outputDir: string;
  fileBaseName?: string;
  schemaVersion: string;
  operatorConfirmedExportWindow: boolean;
  readOnlyCredentialConfirmed: boolean;
  sourcePgUrlForSafetyCheck?: string;
  allowProductionReadOnlyExport?: boolean;
}): Promise<{
  snapshotPath: string;
  manifestPath: string;
  checksumPath: string;
  manifest: BackupManifest;
  verification: BackupVerificationReport;
}> {
  if (!options.operatorConfirmedExportWindow) {
    throw new Error('Operator must explicitly confirm the export window before running a snapshot export.');
  }
  if (!options.readOnlyCredentialConfirmed) {
    throw new Error('Dedicated read-only PostgreSQL credential confirmation is required.');
  }
  if (
    options.sourcePgUrlForSafetyCheck &&
    options.sourcePgUrlForSafetyCheck.includes(KNOWN_PROD_PG_DB_ID) &&
    !options.allowProductionReadOnlyExport
  ) {
    throw new Error('Production PostgreSQL export requires explicit allowProductionReadOnlyExport=true authorization.');
  }

  const resolvedDir = path.resolve(options.outputDir);
  if (!fs.existsSync(resolvedDir)) {
    fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  }
  const baseName = (options.fileBaseName || `scholarpress_backup_${Date.now()}.snapshot.json`).replace(/[^a-zA-Z0-9._-]/g, '_');
  const snapshotPath = path.join(resolvedDir, baseName);

  const runQuery = async (sqlText: string) => {
    assertReadOnlySqlStatement(sqlText);
    return options.client.query(sqlText);
  };

  let inTxn = false;
  try {
    await runQuery('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    inTxn = true;

    const verRes = await runQuery('SELECT version() AS version, current_setting(\'TimeZone\') AS timezone');
    const postgresVersion = String(verRes.rows[0]?.version || 'UNKNOWN');
    const databaseTimezone = String(verRes.rows[0]?.timezone || 'UTC');

    const seqRes = await runQuery(buildSequenceMetadataSql());
    const sequences: BackupSequenceInfo[] = seqRes.rows.map((r) => ({
      sequenceName: String(r.sequencename || ''),
      tableName: String(r.sequencename || '').replace(/_id_seq$/, ''),
      lastValue: r.last_value === null || r.last_value === undefined ? null : Number(r.last_value),
      isCalled: typeof r.is_called === 'boolean' ? r.is_called : null,
    }));

    const tables: Record<string, Array<Record<string, unknown>>> = {};
    for (const m of PG_TO_MONGO_MAPPINGS) {
      const orderClause = m.usesSequenceCounter ? ` ORDER BY "${m.idField}" ASC` : '';
      const res = await runQuery(`SELECT * FROM "${m.pgTable}"${orderClause}`);
      tables[m.pgTable] = res.rows;
    }

    await runQuery('COMMIT');
    inTxn = false;

    const exportedAt = new Date().toISOString();
    const dataset: MigrationDataset = { tables };
    const payload = {
      metadata: {
        postgresVersion,
        schemaVersion: options.schemaVersion,
        timezone: databaseTimezone,
        exportedAt,
        exportComplete: true,
        readOnlyTransaction: true,
        isolationLevel: 'REPEATABLE READ',
        tableCount: PG_TO_MONGO_MAPPINGS.length,
        sequences,
      },
      tables,
    };

    fs.writeFileSync(snapshotPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });

    const manifest = buildBackupManifest({
      snapshotFilePath: snapshotPath,
      postgresVersion,
      schemaVersion: options.schemaVersion,
      databaseTimezone,
      dataset,
      sequences,
      sourceKind: 'repeatable_read_json_snapshot',
      isolationLevel: 'REPEATABLE READ',
      readOnlyTransactionUsed: true,
      exportComplete: true,
      createdAtUtc: exportedAt,
    });

    const { manifestPath, checksumPath } = writeBackupManifestAndChecksum({ snapshotFilePath: snapshotPath, manifest });
    const verification = verifyBackupBundle({
      snapshotFilePath: snapshotPath,
      manifestFilePath: manifestPath,
      checksumFilePath: checksumPath,
    });

    if (verification.status !== 'PASS') {
      throw new Error(`Backup verification failed: ${verification.issues.join(' | ')}`);
    }

    return { snapshotPath, manifestPath, checksumPath, manifest, verification };
  } catch (err) {
    if (inTxn) {
      try {
        await options.client.query('ROLLBACK');
      } catch {
        // safe cleanup
      }
    }
    throw new Error(redactMigrationText(err));
  }
}

export function buildProductionBackupRunbook() {
  return {
    prerequisites: [
      'Explicit operator approval of the Production read-only export window.',
      'Dedicated read-only PostgreSQL role (SELECT-only on public schema, no DDL/DML privileges).',
      'Encrypted local backup destination outside Git (verified covered by .gitignore: backups/, *.dump, *.snapshot.json).',
      'Confirm Production credentials are never reused for MongoDB staging.',
    ],
    commands: {
      customArchiveDump:
        'pg_dump -Fc --no-owner --no-acl -f backups/scholarpress_prod_YYYYMMDD_HHMMZ.dump "$PROD_RO_PG_URL"',
      checksum:
        'sha256sum backups/scholarpress_prod_YYYYMMDD_HHMMZ.dump > backups/scholarpress_prod_YYYYMMDD_HHMMZ.dump.sha256',
      verifyChecksum:
        'sha256sum -c backups/scholarpress_prod_YYYYMMDD_HHMMZ.dump.sha256',
      verifyArchiveToc:
        'pg_restore --list backups/scholarpress_prod_YYYYMMDD_HHMMZ.dump | head -n 60',
    },
    exactRowCountSql: buildExact45TableCountSql(),
    sequenceMetadataSql: buildSequenceMetadataSql(),
    restoreInstructions: [
      'Provision a brand-new, empty, isolated PostgreSQL instance (never overwrite Production).',
      'Verify archive SHA-256 checksum with sha256sum -c before restoring.',
      'Run: pg_restore --no-owner --no-acl --exit-on-error -d "$ISOLATED_RESTORE_PG_URL" backups/<file>.dump',
      'Execute exactRowCountSql and sequenceMetadataSql on both source (read-only) and restored DB.',
      'Confirm 45/45 table row counts and sequence floors match 100%, including soft-deleted and financial records.',
    ],
    failureRecoveryInstructions: [
      'If pg_dump exits non-zero or checksum fails, discard the partial file immediately; source PostgreSQL is untouched.',
      'Re-run only after resolving network timeout or read-replica lag.',
      'Never proceed to Phase 5D with an unverified or partial backup.',
      'If restore verification reveals missing rows or sequence drift, STOP and diagnose before any migration writes.',
    ],
  };
}
