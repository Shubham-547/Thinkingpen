import {
  INFRASTRUCTURE_ONLY_COLLECTIONS,
  MAPPING_BY_PG_TABLE,
  PG_TO_MONGO_MAPPINGS,
  validateMappingRegistry,
} from './mapping.ts';
import { checkOfflineUniqueConstraints } from './preflight.ts';
import {
  buildExecutionOrder,
  computeExpectedCounterFloor,
  orderCommentsParentsBeforeReplies,
} from './runner.ts';
import { transformRowForCollection } from './transformers.ts';
import type {
  DryRunFinancialSummary,
  DryRunResult,
  DryRunTableSummary,
  MigrationDataset,
  MigrationStatusVerdict,
  TransformIssue,
} from './types.ts';

/**
 * Offline Read-Only Dry-Run Engine (Phase 5B).
 *
 * - Never writes to PostgreSQL or MongoDB Atlas.
 * - Reports `SOURCE DATA NOT AVAILABLE` when no dataset is provided.
 * - Validates mappings, unknown tables/collections, transforms, duplicates,
 *   unique keys, FK orphans, self-referential comments, financial invariants,
 *   document sizes, batch counts, and expected MAX(id) counter floors.
 */

function toPaiseNumber(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

function estimateBytes(doc: Record<string, unknown>): number {
  try {
    return Buffer.byteLength(JSON.stringify(doc), 'utf8');
  } catch {
    return 0;
  }
}

export function runOfflineDryRun(options: {
  migrationId?: string;
  dataset?: MigrationDataset | null;
  batchSize?: number;
  knownMongoCollections?: string[];
} = {}): DryRunResult {
  const migrationId = options.migrationId ?? 'dry-run-offline';
  const batchSize = Math.max(1, Math.min(10_000, options.batchSize ?? 500));
  const registryCheck = validateMappingRegistry();
  const executionOrder = buildExecutionOrder(PG_TO_MONGO_MAPPINGS);

  const unresolvedIssues: string[] = [];
  if (!registryCheck.ok) {
    if (registryCheck.missingMappings.length > 0) {
      unresolvedIssues.push(`Missing collection mappings: ${registryCheck.missingMappings.join(', ')}`);
    }
    if (registryCheck.duplicatePgTables.length > 0) {
      unresolvedIssues.push(`Duplicate PG table mappings: ${registryCheck.duplicatePgTables.join(', ')}`);
    }
    if (registryCheck.duplicateMongoCollections.length > 0) {
      unresolvedIssues.push(`Duplicate Mongo collection mappings: ${registryCheck.duplicateMongoCollections.join(', ')}`);
    }
  }

  const validCollectionSet = new Set<string>([
    ...PG_TO_MONGO_MAPPINGS.map((m) => m.mongoCollection),
    ...INFRASTRUCTURE_ONLY_COLLECTIONS,
  ]);
  const unknownCollections = (options.knownMongoCollections ?? []).filter(
    (name) => !validCollectionSet.has(name)
  );
  if (unknownCollections.length > 0) {
    unresolvedIssues.push(`Unknown MongoDB collections: ${unknownCollections.join(', ')}`);
  }

  const emptyFinance: DryRunFinancialSummary = {
    paymentsCount: 0,
    capturedPaymentsCount: 0,
    refundedPaymentsCount: 0,
    grossCapturedPaise: 0,
    grossRefundedPaise: 0,
    commissionTotalPaise: 0,
    platformFeeTotalPaise: 0,
    creatorShareTotalPaise: 0,
    walletAvailableTotalPaise: 0,
    walletTotalEarnedPaise: 0,
    walletTotalWithdrawnPaise: 0,
    discrepancies: [],
  };

  if (!options.dataset) {
    return {
      migrationId,
      mode: 'dry-run',
      writesPerformed: false,
      sourceModified: false,
      destinationModified: false,
      actualMigrationExecuted: false,
      sourceAvailable: false,
      overallStatus: unresolvedIssues.length > 0 ? 'BLOCKER' : 'SOURCE DATA NOT AVAILABLE',
      mappingCount: PG_TO_MONGO_MAPPINGS.length,
      infrastructureOnlyCollections: INFRASTRUCTURE_ONLY_COLLECTIONS,
      unknownTables: [],
      unknownCollections,
      executionOrder,
      batchSize,
      totalInputRows: 0,
      totalValidRows: 0,
      totalInvalidRows: 0,
      totalEstimatedBytes: 0,
      tableSummaries: [],
      financialSummary: emptyFinance,
      counterPlan: {},
      unresolvedIssues,
      generatedAt: new Date().toISOString(),
    };
  }

  const rawTables = options.dataset.tables ?? {};
  const unknownTables = Object.keys(rawTables).filter((name) => !MAPPING_BY_PG_TABLE.has(name));
  if (unknownTables.length > 0) {
    unresolvedIssues.push(`Unknown source tables supplied: ${unknownTables.join(', ')}`);
  }

  const transformedByTable = new Map<string, Array<Record<string, unknown>>>();
  const validIdSets = new Map<string, Set<number | string>>();
  const tableSummaries: DryRunTableSummary[] = [];
  const counterPlan: Record<string, number> = {};

  let totalInputRows = 0;
  let totalValidRows = 0;
  let totalInvalidRows = 0;
  let totalEstimatedBytes = 0;
  let hasBlocker = unresolvedIssues.length > 0;
  let hasWarning = false;

  // Pass 1: Transform rows and check duplicate IDs + unique keys
  for (const tableName of executionOrder) {
    const mapping = MAPPING_BY_PG_TABLE.get(tableName)!;
    const rawRows = Array.isArray(rawTables[tableName]) ? rawTables[tableName] : [];
    const orderedRows =
      mapping.requiresParentBeforeChildOrdering && rawRows.length > 0
        ? orderCommentsParentsBeforeReplies(rawRows, mapping.idField, 'parentId').ordered
        : rawRows;

    const validDocs: Array<Record<string, unknown>> = [];
    const issues: TransformIssue[] = [];
    const seenIds = new Set<number | string>();
    let duplicateIdCount = 0;
    let invalidRows = 0;

    for (const row of orderedRows) {
      const res = transformRowForCollection(mapping, row);
      issues.push(...res.issues);
      if (!res.ok || !res.document) {
        invalidRows += 1;
        continue;
      }
      const idVal = res.document[mapping.idField];
      if (typeof idVal === 'number' || typeof idVal === 'string') {
        if (seenIds.has(idVal)) {
          duplicateIdCount += 1;
          issues.push({
            table: tableName,
            rowId: idVal,
            field: mapping.idField,
            code: 'DUPLICATE_PRIMARY_ID',
            severity: 'error',
            message: `Duplicate primary ID ${idVal} in table "${tableName}".`,
          });
          continue;
        }
        seenIds.add(idVal);
      }
      validDocs.push(res.document);
    }

    const uniqueConflicts = checkOfflineUniqueConstraints(mapping, validDocs);
    const uniqueConflictCount = uniqueConflicts.reduce(
      (sum, c) => sum + c.duplicateGroupCount + c.emptyStringCount,
      0
    );
    for (const uc of uniqueConflicts) {
      issues.push({
        table: tableName,
        rowId: uc.sampleDuplicateIds[0] ?? uc.sampleEmptyStringIds[0] ?? null,
        field: uc.fields.join(','),
        code: 'UNIQUE_KEY_CONFLICT',
        severity: 'error',
        message: `Unique constraint "${uc.indexName}" has ${uc.duplicateGroupCount} duplicate group(s) and ${uc.emptyStringCount} empty-string anomaly(ies).`,
      });
    }

    // Check self-referential comment ordering orphans / cycles
    if (mapping.requiresParentBeforeChildOrdering && rawRows.length > 0) {
      const ordCheck = orderCommentsParentsBeforeReplies(rawRows, mapping.idField, 'parentId');
      for (const orphanId of ordCheck.orphanReplyIds) {
        issues.push({
          table: tableName,
          rowId: orphanId,
          field: 'parentId',
          code: 'ORPHAN_COMMENT_PARENT',
          severity: 'error',
          message: `Comment ${orphanId} references a missing parent comment.`,
        });
      }
      for (const cycleId of ordCheck.cycleIds) {
        issues.push({
          table: tableName,
          rowId: cycleId,
          field: 'parentId',
          code: 'COMMENT_PARENT_CYCLE',
          severity: 'error',
          message: `Comment ${cycleId} is part of a parentId cycle.`,
        });
      }
    }

    const expectedMaxId = computeExpectedCounterFloor(validDocs, mapping.idField);
    if (mapping.usesSequenceCounter && expectedMaxId > 0) {
      counterPlan[mapping.mongoCollection] = expectedMaxId;
    }

    let tableBytes = 0;
    for (const doc of validDocs) {
      tableBytes += estimateBytes(doc);
    }
    const avgDocBytes = validDocs.length > 0 ? Math.round(tableBytes / validDocs.length) : 0;
    const estimatedBatches = validDocs.length > 0 ? Math.ceil(validDocs.length / batchSize) : 0;

    transformedByTable.set(tableName, validDocs);
    validIdSets.set(tableName, seenIds);

    totalInputRows += rawRows.length;
    totalValidRows += validDocs.length;
    totalInvalidRows += invalidRows;
    totalEstimatedBytes += tableBytes;

    tableSummaries.push({
      pgTable: tableName,
      mongoCollection: mapping.mongoCollection,
      domain: mapping.domain,
      inputRows: rawRows.length,
      validRows: validDocs.length,
      invalidRows,
      duplicateIdCount,
      uniqueConflictCount,
      orphanFkCount: 0,
      expectedMaxId,
      estimatedAvgDocBytes: avgDocBytes,
      estimatedTotalBytes: tableBytes,
      estimatedBatches,
      status: 'PASS',
      issues,
    });
  }

  // Pass 2: Foreign key orphan detection across all valid transformed rows
  for (const summary of tableSummaries) {
    const mapping = MAPPING_BY_PG_TABLE.get(summary.pgTable)!;
    const docs = transformedByTable.get(summary.pgTable) ?? [];
    let orphanCount = 0;

    for (const fk of mapping.foreignKeys) {
      const targetIds = validIdSets.get(fk.targetTable) ?? new Set<number | string>();
      // Skip external FK checks only if target table wasn't included AND no rows exist anywhere for it?
      // No — strictly detect orphans when dataset supplies rows!
      for (const doc of docs) {
        const fkVal = doc[fk.field];
        if (fkVal === null || fkVal === undefined) {
          if (!fk.nullable) {
            orphanCount += 1;
            summary.issues.push({
              table: summary.pgTable,
              rowId: (doc[mapping.idField] as number | string | null) ?? null,
              field: fk.field,
              code: 'NULL_REQUIRED_FK',
              severity: 'error',
              message: `Required FK "${fk.field}" referencing "${fk.targetTable}.${fk.targetField}" is null/missing.`,
            });
          }
          continue;
        }
        if ((typeof fkVal === 'number' || typeof fkVal === 'string') && !targetIds.has(fkVal)) {
          orphanCount += 1;
          summary.issues.push({
            table: summary.pgTable,
            rowId: (doc[mapping.idField] as number | string | null) ?? null,
            field: fk.field,
            code: 'ORPHAN_FK',
            severity: 'error',
            message: `FK "${fk.field}"=${fkVal} does not exist in "${fk.targetTable}".`,
          });
        }
      }
    }

    summary.orphanFkCount = orphanCount;
    const errorCount = summary.issues.filter((i) => i.severity === 'error').length;
    const warnCount = summary.issues.filter((i) => i.severity === 'warning').length;
    if (errorCount > 0) {
      summary.status = 'BLOCKER';
      hasBlocker = true;
      unresolvedIssues.push(`${summary.pgTable}: ${errorCount} blocking issue(s) found.`);
    } else if (warnCount > 0) {
      summary.status = 'WARNING';
      hasWarning = true;
    } else {
      summary.status = 'PASS';
    }
  }

  // Pass 3: Financial relationship & integer-paise invariant validation
  const paymentDocs = transformedByTable.get('payments') ?? [];
  const commissionDocs = transformedByTable.get('commission_records') ?? [];
  const walletDocs = transformedByTable.get('creator_wallets') ?? [];
  const purchaseDocs = transformedByTable.get('purchases') ?? [];

  const paymentById = new Map<number | string, Record<string, unknown>>();
  let capturedCount = 0;
  let refundedCount = 0;
  let grossCapturedPaise = 0;
  let grossRefundedPaise = 0;
  const finDiscrepancies: string[] = [];

  for (const p of paymentDocs) {
    if (typeof p.id === 'number' || typeof p.id === 'string') paymentById.set(p.id, p);
    const amt = toPaiseNumber(p.amountPaise ?? p.amount);
    if (p.status === 'captured') {
      capturedCount += 1;
      grossCapturedPaise += amt;
    } else if (p.status === 'refunded') {
      refundedCount += 1;
      grossRefundedPaise += amt;
    }
  }

  let commissionTotalPaise = 0;
  let platformFeeTotalPaise = 0;
  let creatorShareTotalPaise = 0;
  for (const c of commissionDocs) {
    const gross = toPaiseNumber(c.grossAmountPaise ?? c.grossAmount);
    const fee = toPaiseNumber(c.platformFeePaise ?? c.platformFee);
    const share = toPaiseNumber(c.creatorSharePaise ?? c.creatorShare);
    commissionTotalPaise += gross;
    platformFeeTotalPaise += fee;
    creatorShareTotalPaise += share;

    if (fee + share !== gross) {
      finDiscrepancies.push(
        `commission_records id=${String(c.id)}: platformFee (${fee}) + creatorShare (${share}) != gross (${gross}).`
      );
    }
    const payment = paymentById.get(c.paymentId as number | string);
    if (payment) {
      const pAmt = toPaiseNumber(payment.amountPaise ?? payment.amount);
      if (gross !== pAmt) {
        finDiscrepancies.push(
          `commission_records id=${String(c.id)}: gross (${gross}) != payment (${String(c.paymentId)}) amount (${pAmt}).`
        );
      }
    }
  }

  let walletAvailableTotalPaise = 0;
  let walletTotalEarnedTotalPaise = 0;
  let walletTotalWithdrawnPaise = 0;
  for (const w of walletDocs) {
    const avail = toPaiseNumber(w.availableBalancePaise ?? w.availableBalance);
    const earned = toPaiseNumber(w.totalEarnedPaise ?? w.totalEarned);
    const withdrawn = toPaiseNumber(w.totalWithdrawnPaise ?? w.totalWithdrawn);
    walletAvailableTotalPaise += avail;
    walletTotalEarnedTotalPaise += earned;
    walletTotalWithdrawnPaise += withdrawn;
    if (avail < 0) {
      finDiscrepancies.push(`creator_wallets id=${String(w.id)}: negative availableBalancePaise (${avail}).`);
    }
  }

  for (const pu of purchaseDocs) {
    const payment = paymentById.get(pu.paymentId as number | string);
    if (payment) {
      const paid = toPaiseNumber(pu.pricePaidPaise ?? pu.pricePaid);
      const pAmt = toPaiseNumber(payment.amountPaise ?? payment.amount);
      if (paid !== pAmt) {
        finDiscrepancies.push(
          `purchases id=${String(pu.id)}: pricePaid (${paid}) != payment (${String(pu.paymentId)}) amount (${pAmt}).`
        );
      }
    }
  }

  if (finDiscrepancies.length > 0) {
    hasBlocker = true;
    unresolvedIssues.push(...finDiscrepancies);
  }

  const financialSummary: DryRunFinancialSummary = {
    paymentsCount: paymentDocs.length,
    capturedPaymentsCount: capturedCount,
    refundedPaymentsCount: refundedCount,
    grossCapturedPaise,
    grossRefundedPaise,
    commissionTotalPaise,
    platformFeeTotalPaise,
    creatorShareTotalPaise,
    walletAvailableTotalPaise,
    walletTotalEarnedPaise: walletTotalEarnedTotalPaise,
    walletTotalWithdrawnPaise,
    discrepancies: finDiscrepancies,
  };

  const overallStatus: MigrationStatusVerdict = hasBlocker
    ? 'BLOCKER'
    : hasWarning
    ? 'WARNING'
    : 'PASS';

  return {
    migrationId,
    mode: 'dry-run',
    writesPerformed: false,
    sourceModified: false,
    destinationModified: false,
    actualMigrationExecuted: false,
    sourceAvailable: true,
    overallStatus,
    mappingCount: PG_TO_MONGO_MAPPINGS.length,
    infrastructureOnlyCollections: INFRASTRUCTURE_ONLY_COLLECTIONS,
    unknownTables,
    unknownCollections,
    executionOrder,
    batchSize,
    totalInputRows,
    totalValidRows,
    totalInvalidRows,
    totalEstimatedBytes,
    tableSummaries,
    financialSummary,
    counterPlan,
    unresolvedIssues,
    generatedAt: new Date().toISOString(),
  };
}
