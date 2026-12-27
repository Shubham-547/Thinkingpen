import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildProductionBackupAndTargetPlan,
  buildProductionCutoverChecklist,
  evaluateProductionReadinessGate,
  executeProductionMigrationBlocked,
  ProductionExecutionBlockedError,
  type ProductionReadinessInput,
} from './production-readiness.ts';

function fullyPassingInput(): ProductionReadinessInput {
  return {
    phase5dPassed: true,
    phase5ePassed: true,
    productionBackupVerified: true,
    productionTargetVerified: true,
    preflightPassed: true,
    financialReconciliationPassed: true,
    restoreTestPassed: true,
    monitoringLimitationsAccepted: true,
    schemaVersionSupported: true,
    sourceTableCount: 45,
    destinationCollectionCount: 47,
    explicitApprovalReference: 'APPROVAL-TEST-REF-ONLY',
    criticalOpenDefects: 0,
    highOpenDefects: 0,
  };
}

describe('Phase 5F — Production Readiness Gate & Cutover Controls', () => {
  it('returns NOT READY — NO-GO when Phase 5D/5E and real backups are incomplete', () => {
    const gate = evaluateProductionReadinessGate({
      phase5dPassed: false,
      phase5ePassed: false,
      productionBackupVerified: false,
      productionTargetVerified: false,
      preflightPassed: false,
      financialReconciliationPassed: false,
      restoreTestPassed: false,
      monitoringLimitationsAccepted: false,
      schemaVersionSupported: false,
      sourceTableCount: null,
      destinationCollectionCount: null,
      explicitApprovalReference: null,
      criticalOpenDefects: 0,
      highOpenDefects: 0,
    });
    assert.equal(gate.verdict, 'NOT READY — NO-GO');
    assert.equal(gate.executionPermitted, false);
    assert.ok(gate.blockers.length >= 9);
  });

  it('blocks when table/collection counts mismatch, backups missing, or defects remain open', () => {
    const bad = evaluateProductionReadinessGate({
      ...fullyPassingInput(),
      productionBackupVerified: false,
      sourceTableCount: 44,
      destinationCollectionCount: 46,
      highOpenDefects: 1,
    });
    assert.equal(bad.verdict, 'CONDITIONALLY READY — BLOCKERS REMAIN');
    assert.equal(bad.executionPermitted, false);
    assert.ok(bad.blockers.some((b) => /backup/i.test(b)));
    assert.ok(bad.blockers.some((b) => /44/.test(b)));
    assert.ok(bad.blockers.some((b) => /46/.test(b)));
    assert.ok(bad.blockers.some((b) => /high-severity/i.test(b)));
  });

  it('still sets executionPermitted=false and throws when executeProductionMigrationBlocked is called even with all checks true', () => {
    const gate = evaluateProductionReadinessGate(fullyPassingInput());
    assert.equal(gate.verdict, 'READY FOR PRODUCTION APPROVAL');
    assert.equal(gate.executionPermitted, false);

    assert.throws(
      () => executeProductionMigrationBlocked(fullyPassingInput()),
      ProductionExecutionBlockedError
    );
  });

  it('warns if monitoring limitations are not explicitly accepted', () => {
    const gate = evaluateProductionReadinessGate({
      ...fullyPassingInput(),
      monitoringLimitationsAccepted: false,
    });
    assert.equal(gate.verdict, 'CONDITIONALLY READY — BLOCKERS REMAIN');
    assert.ok(gate.warnings.some((w) => /MONITORING_OPERATION_PG_ONLY/.test(w)));
  });

  it('keeps all 10 Production cutover approval checklist items unapproved by default', () => {
    const list = buildProductionCutoverChecklist();
    assert.equal(list.length, 10);
    for (const item of list) {
      assert.equal(item.approved, false);
      assert.equal(item.approvedBy, null);
      assert.equal(item.approvedAt, null);
    }
  });

  it('documents realistic rollback without claiming automatic reverse sync', () => {
    const plan = buildProductionBackupAndTargetPlan();
    assert.equal(plan.rollbackRunbook.automaticReverseSyncExists, false);
    assert.match(plan.rollbackRunbook.afterMongoWritesBegin, /NOT a safe rollback/i);
    assert.match(plan.sourceBackupPlan.status, /NOT EXECUTED/i);
    assert.match(plan.targetVerificationPlan.status, /NOT CONNECTED/i);
  });
});
