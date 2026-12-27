import { PG_TO_MONGO_MAPPINGS } from './mapping.ts';
import { checkOfflineUniqueConstraints } from './preflight.ts';
import { decimalToPaiseExact } from './transformers.ts';
import type {
  MigrationDataset,
  MigrationStatusVerdict,
  ReconciliationReport,
  ReconciliationTableResult,
} from './types.ts';

/**
 * Reusable Read-Only Source vs Destination Reconciliation (Phase 5B).
 * Compares row counts, ID sets, duplicate IDs, FK orphans, unique constraints,
 * exact integer-paise financial totals, purchase entitlements, creator totalSales counters,
 * and soft-deleted records.
 */

function asPaise(row: Record<string, unknown>, paiseField: string, decimalField: string): number {
  if (typeof row[paiseField] === 'number' && Number.isFinite(row[paiseField] as number)) {
    return row[paiseField] as number;
  }
  const dec = decimalToPaiseExact(row[decimalField], { allowNegative: true });
  return dec.ok ? dec.value : 0;
}

function isSoftDeleted(row: Record<string, unknown>, field?: string): boolean {
  if (!field) return false;
  return row[field] !== null && row[field] !== undefined;
}

export function reconcileMigrationDatasets(
  source: MigrationDataset,
  destination: MigrationDataset
): ReconciliationReport {
  const destIdSets = new Map<string, Set<number | string>>();
  for (const mapping of PG_TO_MONGO_MAPPINGS) {
    const dRows = destination.tables[mapping.pgTable] ?? [];
    const set = new Set<number | string>();
    for (const r of dRows) {
      const id = r[mapping.idField];
      if (typeof id === 'number' || typeof id === 'string') set.add(id);
    }
    destIdSets.set(mapping.pgTable, set);
  }

  const tables: ReconciliationTableResult[] = [];
  let hasBlocker = false;

  for (const mapping of PG_TO_MONGO_MAPPINGS) {
    const sRows = source.tables[mapping.pgTable] ?? [];
    const dRows = destination.tables[mapping.pgTable] ?? [];

    const sById = new Map<number | string, Record<string, unknown>>();
    for (const r of sRows) {
      const id = r[mapping.idField];
      if (typeof id === 'number' || typeof id === 'string') sById.set(id, r);
    }

    const dSeen = new Set<number | string>();
    const dById = new Map<number | string, Record<string, unknown>>();
    const duplicateDestIds: Array<number | string> = [];
    for (const r of dRows) {
      const id = r[mapping.idField];
      if (typeof id === 'number' || typeof id === 'string') {
        if (dSeen.has(id)) duplicateDestIds.push(id);
        dSeen.add(id);
        dById.set(id, r);
      }
    }

    const missingIds = Array.from(sById.keys()).filter((id) => !dSeen.has(id));
    const extraIds = Array.from(dSeen.values()).filter((id) => !sById.has(id));

    let softDeletedMismatchCount = 0;
    if (mapping.softDeleteField) {
      for (const [id, sRow] of sById.entries()) {
        const dRow = dById.get(id);
        if (!dRow) continue;
        if (isSoftDeleted(sRow, mapping.softDeleteField) !== isSoftDeleted(dRow, mapping.softDeleteField)) {
          softDeletedMismatchCount += 1;
        }
      }
    }

    let orphanFkCount = 0;
    for (const fk of mapping.foreignKeys) {
      const targetIds = destIdSets.get(fk.targetTable) ?? new Set<number | string>();
      for (const dRow of dRows) {
        const val = dRow[fk.field];
        if (val === null || val === undefined) {
          if (!fk.nullable) orphanFkCount += 1;
          continue;
        }
        if ((typeof val === 'number' || typeof val === 'string') && !targetIds.has(val)) {
          orphanFkCount += 1;
        }
      }
    }

    const uniqueConflicts = checkOfflineUniqueConstraints(mapping, dRows);
    const uniqueConflictCount = uniqueConflicts.reduce(
      (sum, c) => sum + c.duplicateGroupCount + c.emptyStringCount,
      0
    );

    const isOk =
      sRows.length === dRows.length &&
      missingIds.length === 0 &&
      extraIds.length === 0 &&
      duplicateDestIds.length === 0 &&
      orphanFkCount === 0 &&
      uniqueConflictCount === 0 &&
      softDeletedMismatchCount === 0;

    if (!isOk) hasBlocker = true;

    tables.push({
      pgTable: mapping.pgTable,
      mongoCollection: mapping.mongoCollection,
      sourceCount: sRows.length,
      destinationCount: dRows.length,
      missingIds,
      extraIds,
      duplicateDestIds,
      orphanFkCount,
      uniqueConflictCount,
      softDeletedMismatchCount,
      status: isOk ? 'PASS' : 'BLOCKER',
    });
  }

  // Financial totals comparison (exact integer paise)
  const sumPaymentStatus = (rows: Array<Record<string, unknown>>, status: string) =>
    rows
      .filter((r) => r.status === status)
      .reduce((acc, r) => acc + asPaise(r, 'amountPaise', 'amount'), 0);

  const sPayments = source.tables.payments ?? [];
  const dPayments = destination.tables.payments ?? [];
  const sComms = source.tables.commission_records ?? [];
  const dComms = destination.tables.commission_records ?? [];
  const sWallets = source.tables.creator_wallets ?? [];
  const dWallets = destination.tables.creator_wallets ?? [];

  const sumField = (rows: Array<Record<string, unknown>>, pField: string, dField: string) =>
    rows.reduce((acc, r) => acc + asPaise(r, pField, dField), 0);

  // Purchase entitlements set diff (`userId:contentId`)
  const entitlementKeys = (rows: Array<Record<string, unknown>>) =>
    new Set(rows.map((r) => `${String(r.userId)}:${String(r.contentId)}`));
  const sEnt = entitlementKeys(source.tables.purchases ?? []);
  const dEnt = entitlementKeys(destination.tables.purchases ?? []);
  let purchaseEntitlementMismatchCount = 0;
  for (const k of sEnt) if (!dEnt.has(k)) purchaseEntitlementMismatchCount += 1;
  for (const k of dEnt) if (!sEnt.has(k)) purchaseEntitlementMismatchCount += 1;

  // Creator profile totalSales counter parity (exact row-to-row comparison, never recomputed blindly)
  const sCreators = new Map(
    (source.tables.creator_profiles ?? []).map((r) => [String(r.id), Number(r.totalSales ?? 0)])
  );
  const dCreators = new Map(
    (destination.tables.creator_profiles ?? []).map((r) => [String(r.id), Number(r.totalSales ?? 0)])
  );
  let creatorSalesCounterMismatchCount = 0;
  for (const [id, sVal] of sCreators.entries()) {
    if (!dCreators.has(id) || dCreators.get(id) !== sVal) creatorSalesCounterMismatchCount += 1;
  }
  for (const id of dCreators.keys()) {
    if (!sCreators.has(id)) creatorSalesCounterMismatchCount += 1;
  }

  const financialDiffs = {
    grossCapturedPaiseDiff: sumPaymentStatus(dPayments, 'captured') - sumPaymentStatus(sPayments, 'captured'),
    grossRefundedPaiseDiff: sumPaymentStatus(dPayments, 'refunded') - sumPaymentStatus(sPayments, 'refunded'),
    commissionTotalPaiseDiff: sumField(dComms, 'grossAmountPaise', 'grossAmount') - sumField(sComms, 'grossAmountPaise', 'grossAmount'),
    walletAvailableTotalPaiseDiff: sumField(dWallets, 'availableBalancePaise', 'availableBalance') - sumField(sWallets, 'availableBalancePaise', 'availableBalance'),
    walletTotalEarnedPaiseDiff: sumField(dWallets, 'totalEarnedPaise', 'totalEarned') - sumField(sWallets, 'totalEarnedPaise', 'totalEarned'),
    walletTotalWithdrawnPaiseDiff: sumField(dWallets, 'totalWithdrawnPaise', 'totalWithdrawn') - sumField(sWallets, 'totalWithdrawnPaise', 'totalWithdrawn'),
    purchaseEntitlementMismatchCount,
    creatorSalesCounterMismatchCount,
  };

  if (Object.values(financialDiffs).some((v) => v !== 0)) {
    hasBlocker = true;
  }

  const overallStatus: MigrationStatusVerdict = hasBlocker ? 'BLOCKER' : 'PASS';
  return {
    overallStatus,
    tables,
    financialDiffs,
    generatedAt: new Date().toISOString(),
  };
}
