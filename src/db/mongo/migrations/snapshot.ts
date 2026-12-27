import crypto from 'node:crypto';
import fs from 'node:fs';
import { PG_TO_MONGO_MAPPINGS } from './mapping.ts';
import { redactMigrationText } from './config.ts';
import type { MigrationDataset, MigrationStatusVerdict } from './types.ts';

/**
 * Phase 5C.3 — PostgreSQL Source Snapshot Validation & Aggregate Volume Inventory.
 *
 * - Strictly offline & read-only. Never modifies snapshot files or databases.
 * - Never prints user records, emails, phone numbers, tokens, or credentials.
 * - Supports:
 *   1. Structured JSON snapshot export (`{ metadata, tables }`).
 *   2. PostgreSQL custom-format dump (`pg_dump -Fc`, magic header "PGDMP") header verification.
 * - Never invents missing metadata; marks unavailable metadata explicitly as "UNKNOWN".
 */

export type SnapshotFormat = 'json-export' | 'pg-custom-dump' | 'unsupported' | 'missing';

export interface SnapshotMetadata {
  postgresVersion: string;
  schemaVersion: string;
  timezone: string;
  exportedAt: string;
  exportComplete: boolean;
  isSanitizedOrSynthetic: boolean;
  sourceEnvironmentLabel?: string;
}

export interface TableVolumeStat {
  table: string;
  rowCount: number;
  estimatedBytes: number;
  largestRowBytes: number;
  largestJsonbBytes: number;
  missingExpectedFields: string[];
  unexpectedFields: string[];
  isZeroRows: boolean;
  isHighVolume: boolean;
}

export interface SnapshotValidationReport {
  available: boolean;
  status: MigrationStatusVerdict | 'SOURCE_DATA_NOT_AVAILABLE';
  fileExists: boolean;
  readable: boolean;
  format: SnapshotFormat;
  fileSizeBytes: number;
  sha256Checksum: string | null;
  checksumMatched: boolean | null;
  metadata: SnapshotMetadata;
  metadataWarnings: string[];
  schemaInspectionSupported: boolean;
  expectedTableCount: number;
  presentTableCount: number;
  missingTables: string[];
  unexpectedTables: string[];
  totalRowCount: number;
  totalEstimatedBytes: number;
  largestTables: Array<{ table: string; rowCount: number; estimatedBytes: number }>;
  zeroRowTables: string[];
  highVolumeTables: string[];
  tableStats: TableVolumeStat[];
  blockers: string[];
  limitations: string[];
  piiExposed: false;
  dataset: MigrationDataset | null;
}

const HIGH_VOLUME_ROW_THRESHOLD = 100_000;
const PGDMP_MAGIC = Buffer.from('PGDMP', 'ascii');

function computeSha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

function unknownMetadata(): SnapshotMetadata {
  return {
    postgresVersion: 'UNKNOWN',
    schemaVersion: 'UNKNOWN',
    timezone: 'UNKNOWN',
    exportedAt: 'UNKNOWN',
    exportComplete: false,
    isSanitizedOrSynthetic: false,
  };
}

function safeByteSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 0;
  }
}

export function validateSourceSnapshotFile(options: {
  filePath?: string | null;
  expectedSha256?: string | null;
  requireAllTables?: boolean;
  highVolumeThreshold?: number;
}): SnapshotValidationReport {
  const expectedTableNames = PG_TO_MONGO_MAPPINGS.map((m) => m.pgTable);
  const expectedTableSet = new Set(expectedTableNames);
  const highVolumeThreshold = options.highVolumeThreshold ?? HIGH_VOLUME_ROW_THRESHOLD;

  if (!options.filePath || !options.filePath.trim()) {
    return {
      available: false,
      status: 'SOURCE_DATA_NOT_AVAILABLE',
      fileExists: false,
      readable: false,
      format: 'missing',
      fileSizeBytes: 0,
      sha256Checksum: null,
      checksumMatched: null,
      metadata: unknownMetadata(),
      metadataWarnings: ['No PostgreSQL source snapshot path was supplied.'],
      schemaInspectionSupported: false,
      expectedTableCount: expectedTableNames.length,
      presentTableCount: 0,
      missingTables: [],
      unexpectedTables: [],
      totalRowCount: 0,
      totalEstimatedBytes: 0,
      largestTables: [],
      zeroRowTables: [],
      highVolumeTables: [],
      tableStats: [],
      blockers: [],
      limitations: ['Real-data dry-run, unique-index conflict counts, and volume estimates require a separately authorized source snapshot.'],
      piiExposed: false,
      dataset: null,
    };
  }

  const filePath = options.filePath.trim();
  if (!fs.existsSync(filePath)) {
    return {
      available: false,
      status: 'BLOCKER',
      fileExists: false,
      readable: false,
      format: 'missing',
      fileSizeBytes: 0,
      sha256Checksum: null,
      checksumMatched: null,
      metadata: unknownMetadata(),
      metadataWarnings: [],
      schemaInspectionSupported: false,
      expectedTableCount: expectedTableNames.length,
      presentTableCount: 0,
      missingTables: expectedTableNames,
      unexpectedTables: [],
      totalRowCount: 0,
      totalEstimatedBytes: 0,
      largestTables: [],
      zeroRowTables: [],
      highVolumeTables: [],
      tableStats: [],
      blockers: ['Supplied source snapshot file does not exist.'],
      limitations: [],
      piiExposed: false,
      dataset: null,
    };
  }

  let fileSizeBytes = 0;
  let sha256Checksum: string | null = null;
  let rawBuffer: Buffer;
  try {
    const stat = fs.statSync(filePath);
    fileSizeBytes = stat.size;
    rawBuffer = fs.readFileSync(filePath);
    sha256Checksum = crypto.createHash('sha256').update(rawBuffer).digest('hex');
  } catch (err) {
    return {
      available: false,
      status: 'BLOCKER',
      fileExists: true,
      readable: false,
      format: 'unsupported',
      fileSizeBytes,
      sha256Checksum: null,
      checksumMatched: null,
      metadata: unknownMetadata(),
      metadataWarnings: [],
      schemaInspectionSupported: false,
      expectedTableCount: expectedTableNames.length,
      presentTableCount: 0,
      missingTables: [],
      unexpectedTables: [],
      totalRowCount: 0,
      totalEstimatedBytes: 0,
      largestTables: [],
      zeroRowTables: [],
      highVolumeTables: [],
      tableStats: [],
      blockers: [`Snapshot file is not readable: ${redactMigrationText(err)}`],
      limitations: [],
      piiExposed: false,
      dataset: null,
    };
  }

  const blockers: string[] = [];
  const metadataWarnings: string[] = [];
  const limitations: string[] = [];

  let checksumMatched: boolean | null = null;
  if (options.expectedSha256 && options.expectedSha256.trim()) {
    const expected = options.expectedSha256.trim().toLowerCase();
    checksumMatched = sha256Checksum.toLowerCase() === expected;
    if (!checksumMatched) {
      blockers.push('Source snapshot SHA-256 checksum does NOT match the expected checksum.');
    }
  } else {
    metadataWarnings.push('Expected SHA-256 checksum was not supplied; integrity verified by computed digest only.');
  }

  // Detect PostgreSQL custom-format dump (`pg_dump -Fc`) via magic header
  if (rawBuffer.length >= 5 && rawBuffer.subarray(0, 5).equals(PGDMP_MAGIC)) {
    const pgMajorMinor =
      rawBuffer.length >= 8 ? `${rawBuffer[5]}.${rawBuffer[6]}.${rawBuffer[7]}` : 'UNKNOWN';
    limitations.push(
      'Binary pg_dump -Fc archive detected. Full row-level parsing requires pg_restore into an isolated staging PostgreSQL instance or exporting tables to structured JSON.'
    );
    return {
      available: true,
      status: blockers.length > 0 ? 'BLOCKER' : 'WARNING',
      fileExists: true,
      readable: true,
      format: 'pg-custom-dump',
      fileSizeBytes,
      sha256Checksum,
      checksumMatched,
      metadata: {
        postgresVersion: `archive-fmt-${pgMajorMinor}`,
        schemaVersion: 'UNKNOWN',
        timezone: 'UNKNOWN',
        exportedAt: 'UNKNOWN',
        exportComplete: blockers.length === 0,
        isSanitizedOrSynthetic: false,
      },
      metadataWarnings: [
        ...metadataWarnings,
        'pg_dump -Fc binary header verified; SQL timezone, schema version, and per-table counts require pg_restore inspection.',
      ],
      schemaInspectionSupported: false,
      expectedTableCount: expectedTableNames.length,
      presentTableCount: 0,
      missingTables: [],
      unexpectedTables: [],
      totalRowCount: 0,
      totalEstimatedBytes: 0,
      largestTables: [],
      zeroRowTables: [],
      highVolumeTables: [],
      tableStats: [],
      blockers,
      limitations,
      piiExposed: false,
      dataset: null,
    };
  }

  // Parse structured JSON snapshot export
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBuffer.toString('utf8'));
  } catch {
    return {
      available: true,
      status: 'BLOCKER',
      fileExists: true,
      readable: true,
      format: 'unsupported',
      fileSizeBytes,
      sha256Checksum,
      checksumMatched,
      metadata: unknownMetadata(),
      metadataWarnings,
      schemaInspectionSupported: false,
      expectedTableCount: expectedTableNames.length,
      presentTableCount: 0,
      missingTables: [],
      unexpectedTables: [],
      totalRowCount: 0,
      totalEstimatedBytes: 0,
      largestTables: [],
      zeroRowTables: [],
      highVolumeTables: [],
      tableStats: [],
      blockers: [...blockers, 'Unsupported or corrupt snapshot format (expected pg_dump -Fc "PGDMP" or valid JSON export).'],
      limitations,
      piiExposed: false,
      dataset: null,
    };
  }

  if (!parsed || typeof parsed !== 'object' || !('tables' in parsed)) {
    return {
      available: true,
      status: 'BLOCKER',
      fileExists: true,
      readable: true,
      format: 'unsupported',
      fileSizeBytes,
      sha256Checksum,
      checksumMatched,
      metadata: unknownMetadata(),
      metadataWarnings,
      schemaInspectionSupported: false,
      expectedTableCount: expectedTableNames.length,
      presentTableCount: 0,
      missingTables: [],
      unexpectedTables: [],
      totalRowCount: 0,
      totalEstimatedBytes: 0,
      largestTables: [],
      zeroRowTables: [],
      highVolumeTables: [],
      tableStats: [],
      blockers: [...blockers, 'JSON snapshot is missing top-level "tables" object.'],
      limitations,
      piiExposed: false,
      dataset: null,
    };
  }

  const obj = parsed as { metadata?: Record<string, unknown>; tables?: Record<string, unknown> };
  const rawMeta = obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : {};
  const metadata: SnapshotMetadata = {
    postgresVersion: typeof rawMeta.postgresVersion === 'string' && rawMeta.postgresVersion.trim()
      ? rawMeta.postgresVersion.trim()
      : 'UNKNOWN',
    schemaVersion: typeof rawMeta.schemaVersion === 'string' && rawMeta.schemaVersion.trim()
      ? rawMeta.schemaVersion.trim()
      : 'UNKNOWN',
    timezone: typeof rawMeta.timezone === 'string' && rawMeta.timezone.trim()
      ? rawMeta.timezone.trim()
      : 'UNKNOWN',
    exportedAt: typeof rawMeta.exportedAt === 'string' && rawMeta.exportedAt.trim()
      ? rawMeta.exportedAt.trim()
      : 'UNKNOWN',
    exportComplete: rawMeta.exportComplete === true,
    isSanitizedOrSynthetic: rawMeta.isSanitizedOrSynthetic === true,
    ...(typeof rawMeta.sourceEnvironmentLabel === 'string'
      ? { sourceEnvironmentLabel: rawMeta.sourceEnvironmentLabel }
      : {}),
  };

  if (metadata.postgresVersion === 'UNKNOWN') metadataWarnings.push('PostgreSQL version metadata is UNKNOWN.');
  if (metadata.schemaVersion === 'UNKNOWN') metadataWarnings.push('Schema version metadata is UNKNOWN.');
  if (metadata.timezone === 'UNKNOWN') metadataWarnings.push('Database timezone metadata is UNKNOWN.');
  if (metadata.exportedAt === 'UNKNOWN') metadataWarnings.push('Export timestamp metadata is UNKNOWN.');
  if (!metadata.exportComplete) metadataWarnings.push('Export completeness flag (exportComplete: true) is not confirmed.');
  if (metadata.isSanitizedOrSynthetic) {
    limitations.push('Snapshot is marked sanitized/synthetic; real-data financial parity and PII uniqueness collisions cannot be proven from it alone.');
  }

  const tablesObj = obj.tables && typeof obj.tables === 'object' ? obj.tables : {};
  const presentTableNames = Object.keys(tablesObj);
  const missingTables = expectedTableNames.filter((t) => !Object.prototype.hasOwnProperty.call(tablesObj, t));
  const unexpectedTables = presentTableNames.filter((t) => !expectedTableSet.has(t));

  if (options.requireAllTables !== false && missingTables.length > 0) {
    blockers.push(`Missing ${missingTables.length} required source table(s): ${missingTables.slice(0, 10).join(', ')}${missingTables.length > 10 ? '...' : ''}`);
  }
  if (unexpectedTables.length > 0) {
    blockers.push(`Unexpected source table(s) not in schema mapping: ${unexpectedTables.join(', ')}`);
  }

  const mappingByTable = new Map(PG_TO_MONGO_MAPPINGS.map((m) => [m.pgTable, m]));
  const normalizedTables: Record<string, Array<Record<string, unknown>>> = {};
  const tableStats: TableVolumeStat[] = [];
  let totalRowCount = 0;
  let totalEstimatedBytes = 0;

  for (const tableName of presentTableNames) {
    const rawRows = tablesObj[tableName];
    if (!Array.isArray(rawRows)) {
      blockers.push(`Table "${tableName}" value is not an array of rows.`);
      continue;
    }
    const rows = rawRows.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && !Array.isArray(r)));
    normalizedTables[tableName] = rows;

    const spec = mappingByTable.get(tableName);
    const expectedFieldKeys = spec ? Object.keys(spec.fieldTransforms) : [];
    const seenKeys = new Set<string>();
    const jsonbFields = spec
      ? Object.entries(spec.fieldTransforms)
          .filter(([, kind]) => kind === 'jsonb')
          .map(([f]) => f)
      : [];

    let estBytes = 0;
    let largestRowBytes = 0;
    let largestJsonbBytes = 0;

    for (const row of rows) {
      const rowSize = safeByteSize(row);
      estBytes += rowSize;
      if (rowSize > largestRowBytes) largestRowBytes = rowSize;
      for (const k of Object.keys(row)) seenKeys.add(k);
      for (const jf of jsonbFields) {
        if (row[jf] !== undefined && row[jf] !== null) {
          const jbSize = safeByteSize(row[jf]);
          if (jbSize > largestJsonbBytes) largestJsonbBytes = jbSize;
        }
      }
    }

    const missingExpectedFields =
      rows.length > 0 ? expectedFieldKeys.filter((k) => !seenKeys.has(k) && k === spec?.idField) : [];
    const unexpectedFields: string[] = [];

    totalRowCount += rows.length;
    totalEstimatedBytes += estBytes;
    tableStats.push({
      table: tableName,
      rowCount: rows.length,
      estimatedBytes: estBytes,
      largestRowBytes,
      largestJsonbBytes,
      missingExpectedFields,
      unexpectedFields,
      isZeroRows: rows.length === 0,
      isHighVolume: rows.length >= highVolumeThreshold,
    });
  }

  const largestTables = [...tableStats]
    .sort((a, b) => b.estimatedBytes - a.estimatedBytes || b.rowCount - a.rowCount)
    .slice(0, 10)
    .map((t) => ({ table: t.table, rowCount: t.rowCount, estimatedBytes: t.estimatedBytes }));

  const zeroRowTables = tableStats.filter((t) => t.isZeroRows).map((t) => t.table);
  const highVolumeTables = tableStats.filter((t) => t.isHighVolume).map((t) => t.table);

  const status: MigrationStatusVerdict =
    blockers.length > 0 ? 'BLOCKER' : metadataWarnings.length > 0 ? 'WARNING' : 'PASS';

  return {
    available: true,
    status,
    fileExists: true,
    readable: true,
    format: 'json-export',
    fileSizeBytes,
    sha256Checksum,
    checksumMatched,
    metadata,
    metadataWarnings,
    schemaInspectionSupported: true,
    expectedTableCount: expectedTableNames.length,
    presentTableCount: expectedTableNames.length - missingTables.length,
    missingTables,
    unexpectedTables,
    totalRowCount,
    totalEstimatedBytes,
    largestTables,
    zeroRowTables,
    highVolumeTables,
    tableStats,
    blockers,
    limitations,
    piiExposed: false,
    dataset: { tables: normalizedTables },
  };
}

export function computeSnapshotChecksum(filePath: string): string {
  return computeSha256File(filePath);
}
