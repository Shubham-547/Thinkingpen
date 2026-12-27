import type {
  FieldTransformKind,
  TableMappingSpec,
  TransformIssue,
  TransformResult,
} from './types.ts';

/**
 * Pure, Exact Transformation Engine (Phase 5B).
 *
 * - Exact integer arithmetic for money (INR decimal string -> integer paise). NO parseFloat rounding.
 * - Exact basis points conversion ("10.50" -> 1050).
 * - Exact rating hundredths conversion ("4.75" -> 475).
 * - Preserves UTC timestamps and SQL YYYY-MM-DD dates accurately.
 * - Validates JSONB structures for safe BSON storage (rejects `$`-prefixed or dotted keys).
 * - Never silently mutates null/empty/invalid financial values into 0.
 */

const MAX_INT32 = 2_147_483_647;
const MAX_SAFE_PAISE = 9_000_000_000_000_000; // safe margin below Number.MAX_SAFE_INTEGER

function parseExactScaledDecimal(
  raw: unknown,
  scaleDigits: number,
  options: { allowNegative?: boolean; maxAbsScaled?: number; label: string }
): { ok: true; value: number } | { ok: false; reason: string } {
  if (raw === null || raw === undefined) {
    return { ok: false, reason: `${options.label} is null or missing.` };
  }
  const str = typeof raw === 'number'
    ? (Number.isFinite(raw) ? raw.toString() : '')
    : typeof raw === 'string'
    ? raw.trim()
    : '';
  if (!str) {
    return { ok: false, reason: `${options.label} is empty or not a numeric string.` };
  }

  const match = str.match(/^(-)?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    return { ok: false, reason: `${options.label} has invalid decimal format.` };
  }

  const isNegative = Boolean(match[1]);
  const intPart = match[2];
  const fracPart = match[3] ?? '';

  if (isNegative && !options.allowNegative) {
    return { ok: false, reason: `${options.label} cannot be negative.` };
  }
  if (fracPart.length > scaleDigits) {
    // Allow trailing zeros only (e.g., "10.5000" -> scale 2 is "10.50")
    const excess = fracPart.slice(scaleDigits);
    if (!/^0+$/.test(excess)) {
      return { ok: false, reason: `${options.label} exceeds ${scaleDigits} decimal places of precision.` };
    }
  }

  const paddedFrac = fracPart.slice(0, scaleDigits).padEnd(scaleDigits, '0');
  const scale = BigInt(10 ** scaleDigits);
  const absScaled = BigInt(intPart) * scale + BigInt(paddedFrac || '0');
  const signedScaled = isNegative ? -absScaled : absScaled;
  const maxAbs = BigInt(options.maxAbsScaled ?? MAX_SAFE_PAISE);

  if (signedScaled > maxAbs || signedScaled < -maxAbs) {
    return { ok: false, reason: `${options.label} overflows safe integer bounds.` };
  }
  return { ok: true, value: Number(signedScaled) };
}

export function decimalToPaiseExact(
  raw: unknown,
  options: { allowNegative?: boolean } = {}
): { ok: true; value: number } | { ok: false; reason: string } {
  return parseExactScaledDecimal(raw, 2, {
    allowNegative: options.allowNegative ?? false,
    maxAbsScaled: MAX_SAFE_PAISE,
    label: 'money amount',
  });
}

export function decimalToBpsExact(
  raw: unknown
): { ok: true; value: number } | { ok: false; reason: string } {
  const res = parseExactScaledDecimal(raw, 2, {
    allowNegative: false,
    maxAbsScaled: 10_000,
    label: 'commission rate',
  });
  return res;
}

export function decimalToHundredthsExact(
  raw: unknown
): { ok: true; value: number } | { ok: false; reason: string } {
  return parseExactScaledDecimal(raw, 2, {
    allowNegative: false,
    maxAbsScaled: 500,
    label: 'rating',
  });
}

export function validatePositiveIntId(
  raw: unknown,
  options: { allowZero?: boolean; checkInt32?: boolean } = {}
): { ok: true; value: number } | { ok: false; reason: string } {
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return validatePositiveIntId(n, options);
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return { ok: false, reason: 'must be an exact integer.' };
  }
  if (!Number.isSafeInteger(raw)) {
    return { ok: false, reason: 'exceeds Number.MAX_SAFE_INTEGER.' };
  }
  if (options.checkInt32 && raw > MAX_INT32) {
    return { ok: false, reason: 'exceeds int32 bounds.' };
  }
  if (options.allowZero ? raw < 0 : raw <= 0) {
    return { ok: false, reason: options.allowZero ? 'must be >= 0.' : 'must be > 0.' };
  }
  return { ok: true, value: raw };
}

export function normalizeTimestampUtc(
  raw: unknown
): { ok: true; value: Date | null } | { ok: false; reason: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return { ok: false, reason: 'invalid Date instance.' };
    return { ok: true, value: new Date(raw.getTime()) };
  }
  if (typeof raw === 'string' || typeof raw === 'number') {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return { ok: false, reason: 'unparseable timestamp.' };
    return { ok: true, value: d };
  }
  return { ok: false, reason: 'unsupported timestamp type.' };
}

export function normalizeSqlDate(
  raw: unknown
): { ok: true; value: string | null } | { ok: false; reason: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number);
      const check = new Date(Date.UTC(y, m - 1, d));
      if (
        check.getUTCFullYear() === y &&
        check.getUTCMonth() + 1 === m &&
        check.getUTCDate() === d
      ) {
        return { ok: true, value: trimmed };
      }
      return { ok: false, reason: 'invalid calendar date.' };
    }
    const isoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})T/);
    if (isoMatch) return { ok: true, value: isoMatch[1] };
    return { ok: false, reason: 'expected YYYY-MM-DD SQL date string.' };
  }
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const y = raw.getUTCFullYear();
    const m = String(raw.getUTCMonth() + 1).padStart(2, '0');
    const d = String(raw.getUTCDate()).padStart(2, '0');
    return { ok: true, value: `${y}-${m}-${d}` };
  }
  return { ok: false, reason: 'unsupported SQL date value.' };
}

export function validateJsonbForBson(
  value: unknown,
  pathPrefix = ''
): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value === 'boolean' || typeof value === 'string') return { ok: true, value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false, reason: `non-finite number at ${pathPrefix || '$'}` };
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = validateJsonbForBson(value[i], `${pathPrefix}[${i}]`);
      if (!item.ok) return item;
      out.push(item.value);
    }
    return { ok: true, value: out };
  }
  if (typeof value === 'object') {
    if (value instanceof Date) return { ok: true, value: new Date(value.getTime()) };
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.startsWith('$') || k.includes('.')) {
        return {
          ok: false,
          reason: `unsafe BSON key "${k}" at ${pathPrefix || '$'} (cannot start with $ or contain .)`,
        };
      }
      const child = validateJsonbForBson(v, pathPrefix ? `${pathPrefix}.${k}` : k);
      if (!child.ok) return child;
      out[k] = child.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false, reason: `unsupported JSONB value type at ${pathPrefix || '$'}` };
}

function applyFieldTransform(
  kind: FieldTransformKind,
  raw: unknown,
  field: string,
  table: string,
  rowId: number | string | null,
  issues: TransformIssue[],
  nullableSensitive: boolean
): unknown {
  if (raw === undefined) {
    if (nullableSensitive) {
      issues.push({
        table,
        rowId,
        field,
        code: 'MISSING_SENSITIVE_FIELD',
        severity: 'warning',
        message: `Sensitive/nullable field "${field}" is missing (left undefined).`,
      });
    }
    return undefined;
  }
  if (raw === null) return null;

  switch (kind) {
    case 'identity':
      return raw;
    case 'int_id': {
      const allowZero = field !== 'id';
      const r = validatePositiveIntId(raw, { allowZero, checkInt32: false });
      if (!r.ok) {
        issues.push({ table, rowId, field, code: 'INVALID_INT', severity: 'error', message: r.reason });
        return raw;
      }
      return r.value;
    }
    case 'nullable_int_fk': {
      const r = validatePositiveIntId(raw, { allowZero: false });
      if (!r.ok) {
        issues.push({ table, rowId, field, code: 'INVALID_FK', severity: 'error', message: r.reason });
        return raw;
      }
      return r.value;
    }
    case 'decimal_to_paise': {
      if (raw === '') {
        issues.push({
          table,
          rowId,
          field,
          code: 'EMPTY_MONEY_STRING',
          severity: 'error',
          message: 'Money field is an empty string; refusing silent coercion to 0.',
        });
        return raw;
      }
      const r = decimalToPaiseExact(raw);
      if (!r.ok) {
        issues.push({ table, rowId, field, code: 'INVALID_MONEY', severity: 'error', message: r.reason });
        return raw;
      }
      return r.value;
    }
    case 'decimal_to_bps': {
      const r = decimalToBpsExact(raw);
      if (!r.ok) {
        issues.push({ table, rowId, field, code: 'INVALID_BPS', severity: 'error', message: r.reason });
        return raw;
      }
      return r.value;
    }
    case 'decimal_to_hundredths': {
      const r = decimalToHundredthsExact(raw);
      if (!r.ok) {
        issues.push({ table, rowId, field, code: 'INVALID_RATING', severity: 'error', message: r.reason });
        return raw;
      }
      return r.value;
    }
    case 'timestamp_utc': {
      const r = normalizeTimestampUtc(raw);
      if (!r.ok) {
        issues.push({ table, rowId, field, code: 'INVALID_TIMESTAMP', severity: 'error', message: r.reason });
        return raw;
      }
      return r.value;
    }
    case 'sql_date': {
      const r = normalizeSqlDate(raw);
      if (!r.ok) {
        issues.push({ table, rowId, field, code: 'INVALID_SQL_DATE', severity: 'error', message: r.reason });
        return raw;
      }
      return r.value;
    }
    case 'jsonb': {
      let parsed = raw;
      if (typeof raw === 'string') {
        try {
          parsed = JSON.parse(raw);
        } catch {
          issues.push({ table, rowId, field, code: 'INVALID_JSONB', severity: 'error', message: 'Invalid JSON string.' });
          return raw;
        }
      }
      const r = validateJsonbForBson(parsed);
      if (!r.ok) {
        issues.push({ table, rowId, field, code: 'UNSAFE_BSON_KEY', severity: 'error', message: r.reason });
        return raw;
      }
      return r.value;
    }
    case 'lowercase_string': {
      if (typeof raw !== 'string') {
        issues.push({ table, rowId, field, code: 'INVALID_STRING', severity: 'error', message: 'Expected string.' });
        return raw;
      }
      return raw.trim().toLowerCase();
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return raw;
      issues.push({ table, rowId, field, code: 'INVALID_BOOLEAN', severity: 'error', message: 'Expected boolean.' });
      return raw;
    }
    case 'string_array': {
      if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
        issues.push({ table, rowId, field, code: 'INVALID_STRING_ARRAY', severity: 'error', message: 'Expected string[].' });
        return raw;
      }
      return [...raw];
    }
  }
}

export function transformRowForCollection(
  mapping: TableMappingSpec,
  row: Record<string, unknown>
): TransformResult {
  const issues: TransformIssue[] = [];
  const rawId = row[mapping.idField];
  const rowId = typeof rawId === 'number' || typeof rawId === 'string' ? rawId : null;
  const sensitiveSet = new Set(mapping.nullableSensitiveFields ?? []);

  const doc: Record<string, unknown> = { ...row };
  const checkedSensitive = new Set<string>();
  for (const [field, kind] of Object.entries(mapping.fieldTransforms)) {
    if (!Object.prototype.hasOwnProperty.call(row, field)) continue;
    if (sensitiveSet.has(field)) checkedSensitive.add(field);
    doc[field] = applyFieldTransform(
      kind,
      row[field],
      field,
      mapping.pgTable,
      rowId,
      issues,
      sensitiveSet.has(field)
    );
  }
  for (const field of sensitiveSet) {
    if (checkedSensitive.has(field)) continue;
    if (row[field] === undefined) {
      issues.push({
        table: mapping.pgTable,
        rowId,
        field,
        code: 'MISSING_SENSITIVE_FIELD',
        severity: 'warning',
        message: `Sensitive/nullable field "${field}" is missing (left undefined).`,
      });
    }
  }

  // Validate primary ID strictly for tables using integer sequence IDs
  if (mapping.usesSequenceCounter) {
    const idCheck = validatePositiveIntId(doc[mapping.idField], { allowZero: false });
    if (!idCheck.ok) {
      issues.push({
        table: mapping.pgTable,
        rowId,
        field: mapping.idField,
        code: 'INVALID_PRIMARY_ID',
        severity: 'error',
        message: `Primary ID ${idCheck.reason}`,
      });
    }
  }

  // Keep money convenience aliases exact without mutating existing valid paise values
  if (mapping.pgTable === 'payments' && doc.amount !== undefined && doc.amountPaise === undefined && typeof doc.amount === 'number') {
    doc.amountPaise = doc.amount;
  }
  if (mapping.pgTable === 'purchases' && doc.pricePaid !== undefined && doc.pricePaidPaise === undefined && typeof doc.pricePaid === 'number') {
    doc.pricePaidPaise = doc.pricePaid;
  }
  if (mapping.pgTable === 'commission_records') {
    if (doc.grossAmount !== undefined && doc.grossAmountPaise === undefined && typeof doc.grossAmount === 'number') {
      doc.grossAmountPaise = doc.grossAmount;
    }
    if (doc.commissionRate !== undefined && doc.commissionBps === undefined && typeof doc.commissionRate === 'number') {
      doc.commissionBps = doc.commissionRate;
    }
    if (doc.platformFee !== undefined && doc.platformFeePaise === undefined && typeof doc.platformFee === 'number') {
      doc.platformFeePaise = doc.platformFee;
    }
    if (doc.creatorShare !== undefined && doc.creatorSharePaise === undefined && typeof doc.creatorShare === 'number') {
      doc.creatorSharePaise = doc.creatorShare;
    }
  }
  if (mapping.pgTable === 'creator_wallets') {
    if (doc.availableBalance !== undefined && doc.availableBalancePaise === undefined && typeof doc.availableBalance === 'number') {
      doc.availableBalancePaise = doc.availableBalance;
    }
    if (doc.totalEarned !== undefined && doc.totalEarnedPaise === undefined && typeof doc.totalEarned === 'number') {
      doc.totalEarnedPaise = doc.totalEarned;
    }
    if (doc.totalWithdrawn !== undefined && doc.totalWithdrawnPaise === undefined && typeof doc.totalWithdrawn === 'number') {
      doc.totalWithdrawnPaise = doc.totalWithdrawn;
    }
  }
  if (mapping.pgTable === 'withdrawals' && doc.amount !== undefined && doc.amountPaise === undefined && typeof doc.amount === 'number') {
    doc.amountPaise = doc.amount;
  }
  if (mapping.pgTable === 'transactions' && doc.amount !== undefined && doc.amountPaise === undefined && typeof doc.amount === 'number') {
    doc.amountPaise = doc.amount;
  }
  if (mapping.pgTable === 'contents') {
    if (doc.price !== undefined && doc.pricePaise === undefined && typeof doc.price === 'number') {
      doc.pricePaise = doc.price;
    }
    if (doc.avgRating !== undefined && doc.avgRatingHundredths === undefined && typeof doc.avgRating === 'number') {
      doc.avgRatingHundredths = doc.avgRating;
    }
  }
  if (mapping.pgTable === 'users' && typeof doc.username === 'string' && doc.usernameLower === undefined) {
    doc.usernameLower = doc.username.trim().toLowerCase();
  }

  const hasError = issues.some((i) => i.severity === 'error');
  return {
    ok: !hasError,
    document: hasError ? null : doc,
    issues,
  };
}
