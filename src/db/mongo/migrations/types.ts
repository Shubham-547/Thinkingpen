import type { MongoCollectionName } from '../collections.ts';

/**
 * Shared types for ScholarPress Offline Migration Tooling (Phase 5B).
 * Strictly offline & read-only; never imported by server startup.
 */

export type MigrationStatusVerdict =
  | 'PASS'
  | 'WARNING'
  | 'MANUAL REVIEW'
  | 'BLOCKER'
  | 'NOT TESTED'
  | 'SOURCE DATA NOT AVAILABLE';

export type MigrationDomain =
  | 'auth'
  | 'catalog'
  | 'payments'
  | 'community'
  | 'search_analytics'
  | 'admin'
  | 'monitoring';

export type FieldTransformKind =
  | 'identity'
  | 'int_id'
  | 'nullable_int_fk'
  | 'decimal_to_paise'
  | 'decimal_to_bps'
  | 'decimal_to_hundredths'
  | 'timestamp_utc'
  | 'sql_date'
  | 'jsonb'
  | 'lowercase_string'
  | 'boolean'
  | 'string_array';

export interface ForeignKeySpec {
  field: string;
  targetTable: string;
  targetField: string;
  nullable: boolean;
  selfReferential?: boolean;
}

export interface UniqueKeySpec {
  name: string;
  fields: string[];
  partialFilter?: string;
  caseInsensitiveField?: string;
  rejectEmptyString?: boolean;
}

export interface TableMappingSpec {
  pgTable: string;
  mongoCollection: MongoCollectionName;
  domain: MigrationDomain;
  priority: number;
  dependsOn: string[];
  idField: string;
  usesSequenceCounter: boolean;
  retentionPolicy: string;
  fieldTransforms: Record<string, FieldTransformKind>;
  foreignKeys: ForeignKeySpec[];
  uniqueKeys: UniqueKeySpec[];
  nullableSensitiveFields?: string[];
  softDeleteField?: string;
  requiresParentBeforeChildOrdering?: boolean;
  financialCritical?: boolean;
  notes?: string;
}

export interface TransformIssue {
  table: string;
  rowId: number | string | null;
  field: string;
  code: string;
  severity: 'warning' | 'error';
  message: string;
}

export interface TransformResult<T = Record<string, unknown>> {
  ok: boolean;
  document: T | null;
  issues: TransformIssue[];
}

export type CheckpointStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';

export interface MigrationCheckpoint {
  migrationId: string;
  sourceTable: string;
  destinationCollection: MongoCollectionName;
  batchNumber: number;
  startKey: number | string | null;
  endKey: number | string | null;
  processedCount: number;
  successCount: number;
  failureCount: number;
  checkpoint: string | null;
  startedAt: string;
  completedAt: string | null;
  status: CheckpointStatus;
  redactedErrorSummary: string | null;
}

export interface MigrationLedgerEntry {
  migrationId: string;
  runFingerprint: string;
  sourceTable: string;
  destinationCollection: MongoCollectionName;
  batchNumber: number;
  idempotencyKey: string;
  status: CheckpointStatus;
  recordCount: number;
  recordedAt: string;
  redactedSummary: string;
}

export interface DryRunTableSummary {
  pgTable: string;
  mongoCollection: MongoCollectionName;
  domain: MigrationDomain;
  inputRows: number;
  validRows: number;
  invalidRows: number;
  duplicateIdCount: number;
  uniqueConflictCount: number;
  orphanFkCount: number;
  expectedMaxId: number;
  estimatedAvgDocBytes: number;
  estimatedTotalBytes: number;
  estimatedBatches: number;
  status: MigrationStatusVerdict;
  issues: TransformIssue[];
}

export interface DryRunFinancialSummary {
  paymentsCount: number;
  capturedPaymentsCount: number;
  refundedPaymentsCount: number;
  grossCapturedPaise: number;
  grossRefundedPaise: number;
  commissionTotalPaise: number;
  platformFeeTotalPaise: number;
  creatorShareTotalPaise: number;
  walletAvailableTotalPaise: number;
  walletTotalEarnedPaise: number;
  walletTotalWithdrawnPaise: number;
  discrepancies: string[];
}

export interface DryRunResult {
  migrationId: string;
  mode: 'dry-run';
  writesPerformed: false;
  sourceModified: false;
  destinationModified: false;
  actualMigrationExecuted: false;
  sourceAvailable: boolean;
  overallStatus: MigrationStatusVerdict;
  mappingCount: number;
  infrastructureOnlyCollections: readonly string[];
  unknownTables: string[];
  unknownCollections: string[];
  executionOrder: string[];
  batchSize: number;
  totalInputRows: number;
  totalValidRows: number;
  totalInvalidRows: number;
  totalEstimatedBytes: number;
  tableSummaries: DryRunTableSummary[];
  financialSummary: DryRunFinancialSummary;
  counterPlan: Record<string, number>;
  unresolvedIssues: string[];
  generatedAt: string;
}

export interface ReconciliationTableResult {
  pgTable: string;
  mongoCollection: MongoCollectionName;
  sourceCount: number;
  destinationCount: number;
  missingIds: Array<number | string>;
  extraIds: Array<number | string>;
  duplicateDestIds: Array<number | string>;
  orphanFkCount: number;
  uniqueConflictCount: number;
  softDeletedMismatchCount: number;
  status: MigrationStatusVerdict;
}

export interface ReconciliationReport {
  overallStatus: MigrationStatusVerdict;
  tables: ReconciliationTableResult[];
  financialDiffs: {
    grossCapturedPaiseDiff: number;
    grossRefundedPaiseDiff: number;
    commissionTotalPaiseDiff: number;
    walletAvailableTotalPaiseDiff: number;
    walletTotalEarnedPaiseDiff: number;
    walletTotalWithdrawnPaiseDiff: number;
    purchaseEntitlementMismatchCount: number;
    creatorSalesCounterMismatchCount: number;
  };
  generatedAt: string;
}

export interface MigrationDataset {
  tables: Record<string, Array<Record<string, unknown>>>;
}

export interface MigrationReport {
  reportVersion: '1.0';
  migrationId: string;
  overallStatus: MigrationStatusVerdict;
  generatedAt: string;
  writesPerformed: false;
  mappingCoverage: {
    mappedDomainTables: number;
    infrastructureOnlyCollections: readonly string[];
    totalRegisteredCollections: number;
    missingMappings: string[];
  };
  transformations: {
    totalInputRows: number;
    totalValidRows: number;
    totalInvalidRows: number;
  };
  conflictsAndOrphans: {
    duplicateIds: number;
    uniqueConflicts: number;
    orphanFks: number;
    unknownTables: string[];
    unknownCollections: string[];
  };
  financialSummary: DryRunFinancialSummary;
  estimatedStorageBytes: number;
  executionOrder: string[];
  unresolvedIssues: string[];
  redacted: true;
}
