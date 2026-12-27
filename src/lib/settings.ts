import { getOrCompute } from './cache.ts';
import {
  DEFAULT_MONGO_CURRICULUM_TAXONOMY,
  DEFAULT_MONGO_SETTINGS,
  type MongoTaxonomyCategorySeed,
} from '../db/mongo/bootstrap.ts';
import { getAdminSettingsMapMongo } from '../db/mongo/repositories/admin.ts';

/**
 * MongoDB-only application settings & curriculum taxonomy module.
 *
 * Uses `DEFAULT_MONGO_SETTINGS` and `DEFAULT_MONGO_CURRICULUM_TAXONOMY` as the
 * single source of truth.
 */

export type TaxonomyCategory = MongoTaxonomyCategorySeed;

export const DEFAULT_SETTINGS: Array<{ key: string; value: string }> = DEFAULT_MONGO_SETTINGS.map(
  (s) => ({ ...s })
);

export const CURRICULUM_TAXONOMY: TaxonomyCategory[] = DEFAULT_MONGO_CURRICULUM_TAXONOMY.map(
  (cat) => ({
    ...cat,
    subjects: cat.subjects.map((sub) => ({ ...sub })),
  })
);

export interface AdminSettingsMapDeps {
  loadMongoSettingsMap?: () => Promise<Record<string, string>>;
  bypassCache?: boolean;
}

export async function getCachedAdminSettingsMap(
  deps: AdminSettingsMapDeps = {}
): Promise<Record<string, string>> {
  const compute = async (): Promise<Record<string, string>> => {
    const loader = deps.loadMongoSettingsMap ?? (() => getAdminSettingsMapMongo());
    return loader();
  };

  if (deps.bypassCache) {
    return compute();
  }
  return getOrCompute('settings:map_v1', 60_000, compute);
}
