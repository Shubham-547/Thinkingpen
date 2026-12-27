import { PG_TO_MONGO_MAPPINGS, INFRASTRUCTURE_ONLY_COLLECTIONS } from './mapping.ts';
import { validateMappingRegistry } from './mapping.ts';

/**
 * Phase 5F — Production Readiness Evaluator, Gated Cutover Runbook & Approval Checklist.
 *
 * PREPARATION ONLY — NO PRODUCTION CONNECTION, NO MIGRATION, NO WRITES.
 * - Refuses Production by default with NO silent bypass or default approval.
 * - Every checklist approval defaults strictly to `false`.
 * - Never embeds credentials, URIs, or approval tokens in source code.
 */

export type ProductionReadinessVerdict =
  | 'READY FOR PRODUCTION APPROVAL'
  | 'CONDITIONALLY READY — BLOCKERS REMAIN'
  | 'NOT READY — NO-GO';

export interface ProductionReadinessInput {
  phase5dPassed: boolean;
  phase5ePassed: boolean;
  productionBackupVerified: boolean;
  productionTargetVerified: boolean;
  preflightPassed: boolean;
  financialReconciliationPassed: boolean;
  restoreTestPassed: boolean;
  monitoringLimitationsAccepted: boolean;
  schemaVersionSupported: boolean;
  sourceTableCount: number | null;
  destinationCollectionCount: number | null;
  explicitApprovalReference?: string | null;
  criticalOpenDefects: number;
  highOpenDefects: number;
}

export interface ProductionGateResult {
  verdict: ProductionReadinessVerdict;
  executionPermitted: false;
  passedChecks: string[];
  blockers: string[];
  warnings: string[];
  requiredTableCount: number;
  requiredCollectionCount: number;
  evaluatedAt: string;
}

export interface CutoverApprovalItem {
  id: number;
  step: string;
  description: string;
  approved: false;
  approvedBy: null;
  approvedAt: null;
}

export class ProductionExecutionBlockedError extends Error {
  readonly gate: ProductionGateResult;
  constructor(gate: ProductionGateResult) {
    super(
      `Production execution is hard-blocked (${gate.verdict}): ${gate.blockers.join(' | ') || 'Separate explicit operator authorization is required.'}`
    );
    this.name = 'ProductionExecutionBlockedError';
    this.gate = gate;
  }
}

export function evaluateProductionReadinessGate(
  input: ProductionReadinessInput
): ProductionGateResult {
  const registry = validateMappingRegistry();
  const requiredTableCount = PG_TO_MONGO_MAPPINGS.length; // 45
  const requiredCollectionCount =
    PG_TO_MONGO_MAPPINGS.length + INFRASTRUCTURE_ONLY_COLLECTIONS.length; // 47

  const passedChecks: string[] = [];
  const blockers: string[] = [];
  const warnings: string[] = [];

  if (registry.ok) {
    passedChecks.push('Mapping registry complete (45 domain tables + 2 infrastructure = 47 collections).');
  } else {
    blockers.push('Mapping registry validation failed (missing or duplicate mappings).');
  }

  if (input.phase5dPassed) passedChecks.push('Phase 5D isolated staging migration passed.');
  else blockers.push('Phase 5D isolated staging migration has NOT passed.');

  if (input.phase5ePassed) passedChecks.push('Phase 5E staging regression and parity testing passed.');
  else blockers.push('Phase 5E staging application cutover and regression testing has NOT passed.');

  if (input.productionBackupVerified) passedChecks.push('Production source backup verified.');
  else blockers.push('Production source backup has NOT been created or verified.');

  if (input.productionTargetVerified) passedChecks.push('Production MongoDB Atlas target verified.');
  else blockers.push('Production MongoDB Atlas target identity, topology, and capacity have NOT been verified.');

  if (input.preflightPassed) passedChecks.push('Real-data unique-index and relationship preflight passed.');
  else blockers.push('Real-data unique-index and relationship preflight has NOT passed.');

  if (input.financialReconciliationPassed) passedChecks.push('Exact integer-paise financial reconciliation passed.');
  else blockers.push('Exact integer-paise financial reconciliation has NOT passed.');

  if (input.restoreTestPassed) passedChecks.push('Backup restore test passed in isolated target.');
  else blockers.push('Backup restore test has NOT passed in an isolated target.');

  if (input.schemaVersionSupported) passedChecks.push('Source PostgreSQL schema version confirmed supported.');
  else blockers.push('Source PostgreSQL schema version is unverified or unsupported.');

  if (input.sourceTableCount === requiredTableCount) {
    passedChecks.push(`Source table count matches expected (${requiredTableCount}).`);
  } else {
    blockers.push(
      `Unexpected or unavailable source table count (got ${String(input.sourceTableCount)}, expected ${requiredTableCount}).`
    );
  }

  if (input.destinationCollectionCount === requiredCollectionCount) {
    passedChecks.push(`Destination collection count matches expected (${requiredCollectionCount}).`);
  } else {
    blockers.push(
      `Unexpected or unavailable destination collection count (got ${String(input.destinationCollectionCount)}, expected ${requiredCollectionCount}).`
    );
  }

  if (input.criticalOpenDefects > 0) {
    blockers.push(`${input.criticalOpenDefects} critical unresolved defect(s) remain open.`);
  }
  if (input.highOpenDefects > 0) {
    blockers.push(`${input.highOpenDefects} high-severity unresolved defect(s) remain open.`);
  }

  const approvalRef = String(input.explicitApprovalReference || '').trim();
  if (!approvalRef) {
    warnings.push('No explicit operator approval reference recorded (required before any future Production operation).');
  }

  if (input.monitoringLimitationsAccepted) {
    passedChecks.push('Known MongoDB monitoring limitations explicitly accepted.');
  } else {
    warnings.push(
      'MongoDB monitoring parity limitations remain (12 endpoints return 503 MONITORING_OPERATION_PG_ONLY); explicit sign-off required before cutover.'
    );
  }

  let verdict: ProductionReadinessVerdict;
  if (blockers.length > 0) {
    verdict =
      !input.phase5dPassed || !input.phase5ePassed || input.criticalOpenDefects > 0
        ? 'NOT READY — NO-GO'
        : 'CONDITIONALLY READY — BLOCKERS REMAIN';
  } else if (warnings.length > 0) {
    verdict = 'CONDITIONALLY READY — BLOCKERS REMAIN';
  } else {
    verdict = 'READY FOR PRODUCTION APPROVAL';
  }

  return {
    verdict,
    // Phase 5F ALWAYS keeps automated execution hard-blocked.
    executionPermitted: false,
    passedChecks,
    blockers,
    warnings,
    requiredTableCount,
    requiredCollectionCount,
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * Unchecked Production cutover approval checklist matching Section 5F.7.
 * Every item defaults strictly to `approved: false`.
 */
export function buildProductionCutoverChecklist(): CutoverApprovalItem[] {
  const steps: Array<[string, string]> = [
    ['Production source backup', 'Create verified encrypted pg_dump -Fc backup with SHA-256 checksum and confirm restore readiness.'],
    ['Production target verification', 'Verify dedicated Production MongoDB Atlas cluster identity, replica-set topology, TLS, storage capacity, and index/validator specs.'],
    ['Production write freeze', 'Enable maintenance mode, pause background jobs/view/log flushers, and verify zero active source writes.'],
    ['Final snapshot and delta migration', 'Capture final consistent PostgreSQL snapshot and migrate final delta in dependency-safe order with checkpoints.'],
    ['Final reconciliation', 'Verify 100% row/document counts, IDs, relationships, unique keys, and exact integer-paise financial totals.'],
    ['Backend flag transition', 'Transition all required DB_*_BACKEND flags together cleanly with no accidental mixed-backend or dual-write state.'],
    ['Production deployment/restart', 'Restart/deploy Production service only after separate approval and confirm MongoDB startup init succeeds.'],
    ['Smoke tests', 'Verify /api/health, auth, catalog, content, community, finance read-paths, admin privacy shield, and monitoring endpoints.'],
    ['Monitoring period', 'Observe error rates, latency, pool utilization, Atlas metrics, and payment webhook logs throughout stabilization window.'],
    ['Rollback decision', 'Record explicit GO/ROLLBACK decision and owner sign-off before reopening normal writes or exiting maintenance.'],
  ];

  return steps.map(([step, description], idx) => ({
    id: idx + 1,
    step,
    description,
    approved: false,
    approvedBy: null,
    approvedAt: null,
  }));
}

export function buildProductionBackupAndTargetPlan() {
  return {
    sourceBackupPlan: {
      method: 'pg_dump -Fc --no-owner --no-acl (schema + data + sequences)',
      identityVerification: 'Confirm exact host, DB name, PostgreSQL version, and read-only dump account before execution.',
      encryptionAndAccess: 'Store encrypted at rest outside Git with restricted operator-only access; never upload publicly.',
      integrityCheck: 'Record SHA-256 checksum, byte size, export UTC timestamp, timezone, and 45-table row counts.',
      restoreValidation: 'Verify restore on a fresh empty isolated instance before approving cutover.',
      owner: 'Authorized Database Operator',
      status: 'NOT EXECUTED (separate authorization required)',
    },
    targetVerificationPlan: {
      checks: [
        'Confirm Production Atlas cluster ID and exact DB name (never inferred from name alone).',
        'Confirm least-privilege dedicated DB user and IP/network allowlist.',
        'Confirm replica-set topology and logical session timeout (transaction support).',
        'Confirm TLS enforcement and sufficient disk/IOPS/connection headroom.',
        'Confirm all 47 collections, 32 validators, and 163 index specs (preflight unique keys first).',
      ],
      status: 'NOT CONNECTED (strictly prohibited in Phase 5F preparation)',
    },
    cutoverStrategy: {
      approach: 'Controlled maintenance-window write freeze with atomic flag transition (no unapproved dual writes).',
      sequence: [
        'Pause background view-flush, thumbnail, and monitoring collector timers.',
        'Put app in maintenance mode to freeze source PostgreSQL writes.',
        'Take final consistent snapshot and compute checksum.',
        'Run final delta migration with checkpoints and idempotent ledger.',
        'Run exact reconciliation across all 45 tables and financial ledgers.',
        'Set counters strictly >= MAX(id) across all sequence-backed collections.',
        'Align all dependent DB_*_BACKEND flags together (no accidental mixed finance mode).',
        'Restart app, verify startup Mongo init and /api/health, run smoke tests.',
        'Enter active monitoring stabilization window; decide GO or ROLLBACK.',
      ],
    },
    rollbackRunbook: {
      beforeMongoWritesBegin:
        'PostgreSQL remains 100% authoritative. Abandon MongoDB target safely, keep all DB_*_BACKEND flags on postgres, and exit maintenance mode.',
      afterMongoWritesBegin:
        'PostgreSQL becomes stale as soon as MongoDB accepts writes. Flipping DB_*_BACKEND flags back to postgres alone is NOT a safe rollback and risks losing new users, sessions, content, purchases, payments, refunds, wallet ledger changes, commissions, withdrawals, comments, likes, and analytics events. Trigger write freeze, quantify delta from MongoDB checkpoints/op-logs, and execute an approved manual reconciliation runbook before restoring PostgreSQL traffic.',
      automaticReverseSyncExists: false,
      rollbackTriggers: [
        'MongoDB startup initialization or health check failure',
        'Any financial/wallet/payment discrepancy > 0 paise',
        'Auth/session failure or privilege escalation anomaly',
        'Sustained elevated 5xx error rate or transaction abort spike',
        'Data corruption or unexpected unique-key collisions',
      ],
      decisionAuthority: 'Designated Incident Owner + User (explicit approval required)',
    },
    monitoringPlan: {
      watchItems: [
        '/api/health (PG/Mongo reachability and latency)',
        '5xx error rate and p95 API latency',
        'MongoDB Atlas CPU, RAM, connections, disk, and oplog/transaction metrics',
        'Payment webhook failures and refund reconciliation queue',
        'Background job view/log flush backlogs',
      ],
      knownParityGaps:
        '12 admin monitoring endpoints return HTTP 503 MONITORING_OPERATION_PG_ONLY when DB_MONITORING_BACKEND=mongodb. Keep monitoring backend explicitly evaluated before cutover.',
    },
  };
}

/**
 * Hard-blocked Production migration execution stub.
 * Refuses execution under ALL circumstances during this task.
 */
export function executeProductionMigrationBlocked(
  input: ProductionReadinessInput
): never {
  const gate = evaluateProductionReadinessGate(input);
  throw new ProductionExecutionBlockedError(gate);
}
