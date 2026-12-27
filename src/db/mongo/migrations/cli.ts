import fs from 'node:fs';
import { computeResumePlan } from './checkpoints.ts';
import { assertMigrationAllowed, redactMigrationText } from './config.ts';
import { runOfflineDryRun } from './dry-run.ts';
import { validateMappingRegistry } from './mapping.ts';
import { generateMigrationReport } from './reporting.ts';
import { validateSourceSnapshotFile } from './snapshot.ts';
import {
  analyzeStagingCapacity,
  buildBackupAndRollbackPlan,
  inspectMongoStagingReadOnly,
  loadStagingEnvFileIfPresent,
  validateStagingIsolation,
  validateStagingMongoTargetConnection,
} from './staging.ts';
import {
  buildProductionBackupAndTargetPlan,
  buildProductionCutoverChecklist,
  evaluateProductionReadinessGate,
} from './production-readiness.ts';
import { buildFreshStagingVerificationPlan } from './fresh-staging-verify.ts';
import type { MigrationCheckpoint, MigrationDataset } from './types.ts';

/**
 * Offline Migration CLI (Phase 5B + 5C + 5F preparation).
 * Supported read-only commands: `validate`, `dry-run`, `report`, `resume`,
 * `snapshot-validate`, `staging-check`, `staging-validate-mongo`, `fresh-staging-verify`,
 * `capacity`, `production-readiness`.
 * Refuses any live database migration or write operation by default.
 */

function parseArg(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

function readJsonFile<T>(filePath: string): T {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw) as T;
}

async function main() {
  const args = process.argv.slice(2);
  const command = (args[0] || 'validate').trim().toLowerCase();

  try {
    if (command === 'execute' || command === 'migrate' || command === 'live') {
      assertMigrationAllowed({ targetMode: 'live-write' });
      process.exit(1);
    }

    if (command === 'staging-validate-mongo') {
      loadStagingEnvFileIfPresent();
      assertMigrationAllowed({ targetMode: 'staging-readonly-validate' });
      const result = await validateStagingMongoTargetConnection();
      console.log(JSON.stringify({ command: 'staging-validate-mongo', ...result }, null, 2));
      process.exit(result.status === 'VERIFIED' ? 0 : 1);
    }

    assertMigrationAllowed({ targetMode: 'dry-run' });

    if (command === 'validate') {
      const result = validateMappingRegistry();
      console.log(JSON.stringify({ command: 'validate', ...result }, null, 2));
      process.exit(result.ok ? 0 : 1);
    }

    if (command === 'fresh-staging-verify') {
      const plan = buildFreshStagingVerificationPlan();
      console.log(JSON.stringify({ command: 'fresh-staging-verify', ...plan }, null, 2));
      process.exit(plan.offlineStructuralChecks.allChecksPass ? 0 : 1);
    }

    if (command === 'production-readiness') {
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
      console.log(
        JSON.stringify(
          {
            command: 'production-readiness',
            executionPermitted: false,
            gate,
            checklist: buildProductionCutoverChecklist(),
            plans: buildProductionBackupAndTargetPlan(),
          },
          null,
          2
        )
      );
      process.exit(0);
    }

    if (command === 'snapshot-validate') {
      const filePath = parseArg(args, '--input');
      const expectedSha256 = parseArg(args, '--sha256');
      const report = validateSourceSnapshotFile({ filePath, expectedSha256 });
      const { dataset: _omitDataset, ...safeReport } = report;
      console.log(JSON.stringify({ command: 'snapshot-validate', ...safeReport }, null, 2));
      process.exit(report.status === 'BLOCKER' ? 1 : 0);
    }

    if (command === 'staging-check') {
      const isolation = validateStagingIsolation();
      const compatibility = await inspectMongoStagingReadOnly();
      const backupAndRollback = buildBackupAndRollbackPlan();
      console.log(
        JSON.stringify(
          {
            command: 'staging-check',
            writesPerformed: false,
            isolation,
            compatibility,
            backupAndRollback,
          },
          null,
          2
        )
      );
      process.exit(compatibility.status === 'BLOCKER' ? 1 : 0);
    }

    if (command === 'capacity') {
      const fixturePath = parseArg(args, '--input');
      const batchSize = Number(parseArg(args, '--batch-size') || '500') || 500;
      const snap = fixturePath ? validateSourceSnapshotFile({ filePath: fixturePath }) : null;
      const dryRun = runOfflineDryRun({ dataset: snap?.dataset ?? null, batchSize });
      const largestRowBytesByTable: Record<string, number> = {};
      for (const s of snap?.tableStats ?? []) {
        largestRowBytesByTable[s.table] = s.largestRowBytes;
      }
      const capacity = analyzeStagingCapacity(dryRun, { largestRowBytesByTable });
      console.log(JSON.stringify({ command: 'capacity', writesPerformed: false, capacity }, null, 2));
      process.exit(capacity.status === 'BLOCKER' ? 1 : 0);
    }

    if (command === 'dry-run' || command === 'report') {
      const fixturePath = parseArg(args, '--input');
      const batchSize = Number(parseArg(args, '--batch-size') || '500') || 500;
      const migrationId = parseArg(args, '--migration-id') || `offline-${Date.now()}`;
      const dataset = fixturePath ? readJsonFile<MigrationDataset>(fixturePath) : null;
      const dryRun = runOfflineDryRun({ migrationId, dataset, batchSize });

      if (command === 'report') {
        console.log(JSON.stringify(generateMigrationReport(dryRun), null, 2));
      } else {
        console.log(JSON.stringify(dryRun, null, 2));
      }
      process.exit(dryRun.overallStatus === 'BLOCKER' ? 1 : 0);
    }

    if (command === 'resume') {
      const cpPath = parseArg(args, '--checkpoints');
      const migrationId = parseArg(args, '--migration-id') || 'dry-run-offline';
      const table = parseArg(args, '--table') || 'users';
      const checkpoints = cpPath ? readJsonFile<MigrationCheckpoint[]>(cpPath) : [];
      const plan = computeResumePlan(migrationId, table, checkpoints);
      console.log(JSON.stringify({ command: 'resume', writesPerformed: false, plan }, null, 2));
      process.exit(0);
    }

    console.error(
      `Unknown migration CLI command "${command}". Allowed: validate, dry-run, report, resume, snapshot-validate, staging-check, staging-validate-mongo, capacity, production-readiness.`
    );
    process.exit(1);
  } catch (err) {
    console.error(redactMigrationText(err));
    process.exit(1);
  }
}

void main();
