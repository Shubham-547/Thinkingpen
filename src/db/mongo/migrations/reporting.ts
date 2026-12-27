import { redactMigrationText } from './config.ts';
import { validateMappingRegistry } from './mapping.ts';
import type { DryRunResult, MigrationReport } from './types.ts';

/**
 * Structured, Redacted Migration Report Generator (Phase 5B).
 * Never emits secrets, connection strings, emails, or unnecessary PII.
 */

export function generateMigrationReport(dryRun: DryRunResult): MigrationReport {
  const registry = validateMappingRegistry();

  const duplicateIds = dryRun.tableSummaries.reduce((sum, t) => sum + t.duplicateIdCount, 0);
  const uniqueConflicts = dryRun.tableSummaries.reduce((sum, t) => sum + t.uniqueConflictCount, 0);
  const orphanFks = dryRun.tableSummaries.reduce((sum, t) => sum + t.orphanFkCount, 0);

  return {
    reportVersion: '1.0',
    migrationId: dryRun.migrationId,
    overallStatus: dryRun.overallStatus,
    generatedAt: new Date().toISOString(),
    writesPerformed: false,
    mappingCoverage: {
      mappedDomainTables: registry.mappedDomainTables,
      infrastructureOnlyCollections: registry.infrastructureOnlyCollections,
      totalRegisteredCollections: registry.totalRegisteredCollections,
      missingMappings: registry.missingMappings,
    },
    transformations: {
      totalInputRows: dryRun.totalInputRows,
      totalValidRows: dryRun.totalValidRows,
      totalInvalidRows: dryRun.totalInvalidRows,
    },
    conflictsAndOrphans: {
      duplicateIds,
      uniqueConflicts,
      orphanFks,
      unknownTables: dryRun.unknownTables,
      unknownCollections: dryRun.unknownCollections,
    },
    financialSummary: {
      ...dryRun.financialSummary,
      discrepancies: dryRun.financialSummary.discrepancies.map((d) => redactMigrationText(d)),
    },
    estimatedStorageBytes: dryRun.totalEstimatedBytes,
    executionOrder: dryRun.executionOrder,
    unresolvedIssues: dryRun.unresolvedIssues.map((i) => redactMigrationText(i)),
    redacted: true,
  };
}
