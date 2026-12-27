import type { Db } from 'mongodb';
import {
  preflightAllUniqueIndexes,
  type AllUniquePreflightResult,
} from '../indexes.ts';
import type { TableMappingSpec } from './types.ts';

/**
 * Uniqueness Preflight Wrapper (Phase 5B).
 * Supports both live read-only MongoDB Db preflight and offline in-memory dataset checking.
 */

export interface OfflineUniqueConflictReport {
  table: string;
  indexName: string;
  fields: string[];
  duplicateGroupCount: number;
  emptyStringCount: number;
  nullCount: number;
  missingCount: number;
  sampleDuplicateIds: Array<number | string>;
  sampleEmptyStringIds: Array<number | string>;
}

export async function runLiveReadOnlyUniquePreflight(
  db: Db
): Promise<AllUniquePreflightResult> {
  return preflightAllUniqueIndexes(db);
}

/**
 * Checks unique constraints offline against transformed documents.
 * Returns redacted IDs & counts only (never emails, tokens, or secrets).
 */
export function checkOfflineUniqueConstraints(
  mapping: TableMappingSpec,
  docs: Array<Record<string, unknown>>
): OfflineUniqueConflictReport[] {
  const reports: OfflineUniqueConflictReport[] = [];

  for (const uk of mapping.uniqueKeys) {
    const valueBuckets = new Map<string, Array<number | string>>();
    const emptyIds: Array<number | string> = [];
    let nullCount = 0;
    let missingCount = 0;

    for (const doc of docs) {
      const id =
        typeof doc[mapping.idField] === 'number' || typeof doc[mapping.idField] === 'string'
          ? (doc[mapping.idField] as number | string)
          : '';

      if (uk.fields.length === 1) {
        const field = uk.fields[0];
        const hasField = Object.prototype.hasOwnProperty.call(doc, field);
        const val = doc[field];
        const effectiveVal =
          uk.caseInsensitiveField && typeof doc[uk.caseInsensitiveField] === 'string'
            ? (doc[uk.caseInsensitiveField] as string).trim().toLowerCase()
            : val;

        if (!hasField && effectiveVal === undefined) {
          missingCount += 1;
          continue;
        }
        if (effectiveVal === null) {
          nullCount += 1;
          continue;
        }
        if (typeof effectiveVal === 'string' && effectiveVal === '') {
          if (uk.rejectEmptyString && id !== '') emptyIds.push(id);
          continue;
        }

        const key = `${typeof effectiveVal}:${String(effectiveVal)}`;
        const bucket = valueBuckets.get(key) ?? [];
        if (id !== '') bucket.push(id);
        valueBuckets.set(key, bucket);
      } else {
        const parts: string[] = [];
        let hasNullOrMissing = false;
        for (const field of uk.fields) {
          const val = doc[field];
          if (val === undefined || val === null) {
            hasNullOrMissing = true;
            break;
          }
          parts.push(val instanceof Date ? val.toISOString() : `${typeof val}:${String(val)}`);
        }
        if (hasNullOrMissing) {
          nullCount += 1;
          continue;
        }
        const key = parts.join('|');
        const bucket = valueBuckets.get(key) ?? [];
        if (id !== '') bucket.push(id);
        valueBuckets.set(key, bucket);
      }
    }

    let duplicateGroupCount = 0;
    const sampleDuplicateIds: Array<number | string> = [];
    for (const bucket of valueBuckets.values()) {
      if (bucket.length > 1) {
        duplicateGroupCount += 1;
        for (const id of bucket) {
          if (sampleDuplicateIds.length < 25 && !sampleDuplicateIds.includes(id)) {
            sampleDuplicateIds.push(id);
          }
        }
      }
    }

    if (duplicateGroupCount > 0 || emptyIds.length > 0) {
      reports.push({
        table: mapping.pgTable,
        indexName: uk.name,
        fields: uk.fields,
        duplicateGroupCount,
        emptyStringCount: emptyIds.length,
        nullCount,
        missingCount,
        sampleDuplicateIds,
        sampleEmptyStringIds: emptyIds.slice(0, 25),
      });
    }
  }

  return reports;
}
