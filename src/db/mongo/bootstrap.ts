import type { Db } from 'mongodb';
import { getMongoDb } from './client.ts';
import { ALL_MONGO_COLLECTION_NAMES, MONGO_COLLECTIONS } from './collections.ts';
import { getNextSequenceId } from './counters.ts';
import { ensureMongoIndexes } from './indexes.ts';
import { applyMongoValidators } from './validators.ts';
import { seedDefaultAdminSettingsMongo } from './repositories/admin.ts';
import type {
  CategoryDoc,
  CounterDoc,
  MonitoringAlertRuleDoc,
  SubjectDoc,
} from './types.ts';

/**
 * Fresh MongoDB Database Bootstrap & Idempotent Baseline Seeding.
 *
 * - Completely independent of PostgreSQL and Drizzle (zero PG imports).
 * - Safe to run repeatedly on an empty OR already-populated MongoDB database:
 *   - Creates all 47 registered collections (32 with `$jsonSchema` validators).
 *   - Ensures all 163 indexes (unique, TTL, partial, compound).
 *   - Seeds default `admin_settings`, 7 curriculum categories & all subjects, and
 *     optional environment-scoped `monitoring_alert_rules`.
 *   - Never overwrites admin edits, never duplicates rows, and never lowers counters.
 */

export const DEFAULT_MONGO_SETTINGS: Array<{ key: string; value: string }> = [
  { key: 'site_name', value: 'ScholarPress' },
  { key: 'support_email', value: 'editorial@scholarpress.edu' },
  { key: 'default_commission_rate', value: '10' },
  { key: 'min_withdrawal_inr', value: '100' },
  { key: 'require_content_approval', value: 'true' },
  { key: 'announcement_banner', value: '' },
];

export interface MongoTaxonomyCategorySeed {
  name: string;
  slug: string;
  description: string;
  displayOrder: number;
  subjects: Array<{ name: string; slug: string; description: string }>;
}

export const DEFAULT_MONGO_CURRICULUM_TAXONOMY: MongoTaxonomyCategorySeed[] = [
  {
    name: 'Engineering & Technology',
    slug: 'engineering-technology',
    description: 'Mechanical, Civil, Electrical, Computer Science, Electronics, and Chemical Engineering.',
    displayOrder: 1,
    subjects: [
      { name: 'Mechanical Engineering', slug: 'mechanical-engineering', description: 'Thermodynamics, mechanics, manufacturing, and machine design.' },
      { name: 'Civil Engineering', slug: 'civil-engineering', description: 'Structural analysis, geotechnics, surveying, and transportation.' },
      { name: 'Electrical Engineering', slug: 'electrical-engineering', description: 'Power systems, circuits, machines, and control engineering.' },
      { name: 'Computer Science Engineering', slug: 'computer-science-engineering', description: 'Algorithms, databases, OS, networks, and software engineering.' },
      { name: 'Electronics Engineering', slug: 'electronics-engineering', description: 'Analog/digital electronics, VLSI, signal processing, and embedded systems.' },
      { name: 'Chemical Engineering', slug: 'chemical-engineering', description: 'Process engineering, reaction kinetics, and heat/mass transfer.' },
      { name: 'Other', slug: 'engineering-technology-other', description: 'Other Engineering & Technology subjects.' },
    ],
  },
  {
    name: 'Competitive Exams',
    slug: 'competitive-exams',
    description: 'UPSC, BPSC, SSC, Banking, Railway, JEE, and NEET exam preparation.',
    displayOrder: 2,
    subjects: [
      { name: 'UPSC', slug: 'upsc', description: 'Civil Services Prelims, Mains GS, CSAT, and optional notes.' },
      { name: 'BPSC', slug: 'bpsc', description: 'Bihar Public Service Commission exam notes and state GK.' },
      { name: 'SSC', slug: 'ssc', description: 'SSC CGL, CHSL, MTS aptitude, reasoning, and GK.' },
      { name: 'Banking', slug: 'banking', description: 'IBPS, SBI PO/Clerk, RBI Grade B quantitative and awareness guides.' },
      { name: 'Railway', slug: 'railway', description: 'RRB NTPC, Group D, ALP technical and general studies.' },
      { name: 'JEE', slug: 'jee', description: 'JEE Main & Advanced Physics, Chemistry, and Mathematics.' },
      { name: 'NEET', slug: 'neet', description: 'NEET UG Biology, Chemistry, and Physics preparation.' },
      { name: 'Other', slug: 'competitive-exams-other', description: 'Other Competitive Exam subjects.' },
    ],
  },
  {
    name: 'Science',
    slug: 'science',
    description: 'Physics, Chemistry, Biology, Astronomy, and Environmental Science.',
    displayOrder: 3,
    subjects: [
      { name: 'Physics', slug: 'physics', description: 'Mechanics, optics, electromagnetism, and modern physics.' },
      { name: 'Chemistry', slug: 'chemistry', description: 'Organic, inorganic, and physical chemistry study guides.' },
      { name: 'Biology', slug: 'biology', description: 'Botany, zoology, genetics, and human physiology.' },
      { name: 'Astronomy', slug: 'astronomy', description: 'Astrophysics, cosmology, planetary science, and space observation.' },
      { name: 'Environmental Science', slug: 'environmental-science', description: 'Ecology, climate science, conservation, and sustainability.' },
      { name: 'Other', slug: 'science-other', description: 'Other Science subjects.' },
    ],
  },
  {
    name: 'Commerce',
    slug: 'commerce',
    description: 'Accountancy, Economics, Business Studies, Finance, and Taxation.',
    displayOrder: 4,
    subjects: [
      { name: 'Accountancy', slug: 'accountancy', description: 'Financial accounting, corporate accounts, and auditing.' },
      { name: 'Economics', slug: 'economics', description: 'Microeconomics, macroeconomics, and Indian economic development.' },
      { name: 'Business Studies', slug: 'business-studies', description: 'Management principles, marketing, and business law.' },
      { name: 'Finance', slug: 'finance', description: 'Corporate finance, investments, banking, and capital markets.' },
      { name: 'Taxation', slug: 'taxation', description: 'Direct tax, GST, income tax compliance, and tax planning.' },
      { name: 'Other', slug: 'commerce-other', description: 'Other Commerce subjects.' },
    ],
  },
  {
    name: 'Humanities & Social Sciences',
    slug: 'humanities-social-sciences',
    description: 'History, Geography, Political Science, Sociology, Psychology, Philosophy, and Anthropology.',
    displayOrder: 5,
    subjects: [
      { name: 'History', slug: 'history', description: 'Ancient, medieval, modern Indian, and world history.' },
      { name: 'Geography', slug: 'geography', description: 'Physical, human, and Indian geography.' },
      { name: 'Political Science', slug: 'political-science', description: 'Indian polity, constitution, governance, and international relations.' },
      { name: 'Sociology', slug: 'sociology', description: 'Social theory, Indian society, and cultural institutions.' },
      { name: 'Psychology', slug: 'psychology', description: 'Cognitive, developmental, clinical, and behavioral psychology.' },
      { name: 'Philosophy', slug: 'philosophy', description: 'Indian and Western philosophy, logic, and ethics.' },
      { name: 'Anthropology', slug: 'anthropology', description: 'Biological, social-cultural, and archaeological anthropology.' },
      { name: 'Other', slug: 'humanities-social-sciences-other', description: 'Other Humanities & Social Sciences subjects.' },
    ],
  },
  {
    name: 'Literature & Poetry',
    slug: 'literature-poetry',
    description: 'Hindi, English, Urdu, Sanskrit Literature, Poetry, Fiction & Novels, and Drama.',
    displayOrder: 6,
    subjects: [
      { name: 'Hindi Literature', slug: 'hindi-literature', description: 'Hindi Sahitya, prose, criticism, and classical works.' },
      { name: 'English Literature', slug: 'english-literature', description: 'British, American, Indian English writing, and literary theory.' },
      { name: 'Urdu Literature', slug: 'urdu-literature', description: 'Ghazal, nazm, afsana, and classical Urdu prose.' },
      { name: 'Sanskrit Literature', slug: 'sanskrit-literature', description: 'Kavya, natya, grammar, and classical Sanskrit texts.' },
      { name: 'Poetry', slug: 'poetry', description: 'Original poems, verse collections, and prosody.' },
      { name: 'Fiction & Novels', slug: 'fiction-novels', description: 'Short stories, serialized novels, and creative fiction.' },
      { name: 'Drama', slug: 'drama', description: 'Stage plays, dramatic criticism, and screenwriting.' },
      { name: 'Other', slug: 'literature-poetry-other', description: 'Other Literature & Poetry subjects.' },
    ],
  },
  {
    name: 'Other',
    slug: 'other',
    description: 'Interdisciplinary topics, skill guides, and other educational resources.',
    displayOrder: 99,
    subjects: [
      { name: 'Other', slug: 'other-other', description: 'Other general topics and custom subjects.' },
    ],
  },
];

export interface DefaultAlertRuleSeed {
  ruleKey: string;
  title: string;
  service: string;
  metricKey: string;
  operator: string;
  warningThreshold: number;
  criticalThreshold: number;
  unit: string;
  enabled: boolean;
}

export const DEFAULT_MONGO_ALERT_RULES: DefaultAlertRuleSeed[] = [
  { ruleKey: 'process_cpu_high', title: 'High Node.js Process CPU Usage', service: 'node-process', metricKey: 'process_cpu_pct', operator: 'gt', warningThreshold: 75, criticalThreshold: 90, unit: '%', enabled: true },
  { ruleKey: 'heap_utilization_high', title: 'Node.js Heap Utilization Approaching Limit', service: 'node-process', metricKey: 'heap_utilization_pct', operator: 'gt', warningThreshold: 75, criticalThreshold: 90, unit: '%', enabled: true },
  { ruleKey: 'event_loop_lag_high', title: 'High Event Loop P95 Lag', service: 'node-process', metricKey: 'event_loop_p95_ms', operator: 'gt', warningThreshold: 50, criticalThreshold: 150, unit: 'ms', enabled: true },
  { ruleKey: 'api_p95_latency_high', title: 'High API Estimated Histogram P95 Latency', service: 'express-api', metricKey: 'api_p95_ms', operator: 'gt', warningThreshold: 800, criticalThreshold: 2000, unit: 'ms', enabled: true },
  { ruleKey: 'api_error_rate_high', title: 'Elevated API 5xx Error Count (1m)', service: 'express-api', metricKey: 'api_error_count_1m', operator: 'gt', warningThreshold: 5, criticalThreshold: 20, unit: 'errors/m', enabled: true },
  { ruleKey: 'db_pool_utilization_high', title: 'Database Connection Pool Saturation', service: 'mongodb', metricKey: 'db_pool_utilization_pct', operator: 'gt', warningThreshold: 75, criticalThreshold: 90, unit: '%', enabled: true },
  { ruleKey: 'tigris_latency_high', title: 'Slow Tigris Object Storage HEAD Latency', service: 'tigris', metricKey: 'tigris_latency_ms', operator: 'gt', warningThreshold: 1000, criticalThreshold: 2500, unit: 'ms', enabled: true },
];

export async function seedMongoAlertRulesIdempotent(
  db: Db,
  environment: 'preview' | 'production'
): Promise<number> {
  const col = db.collection<MonitoringAlertRuleDoc>(MONGO_COLLECTIONS.monitoringAlertRules);
  let inserted = 0;
  const now = new Date();
  for (const r of DEFAULT_MONGO_ALERT_RULES) {
    const existing = await col.findOne({ environment, ruleKey: r.ruleKey });
    if (existing) continue;
    const id = await getNextSequenceId(MONGO_COLLECTIONS.monitoringAlertRules, { db });
    await col.insertOne({
      id,
      environment,
      ruleKey: r.ruleKey,
      title: r.title,
      service: r.service,
      metricKey: r.metricKey,
      operator: r.operator,
      warningThreshold: r.warningThreshold,
      criticalThreshold: r.criticalThreshold,
      unit: r.unit,
      enabled: r.enabled,
      updatedBy: null,
      updatedAt: now,
    });
    inserted += 1;
  }
  return inserted;
}

export async function seedFreshMongoBaselineData(
  db: Db,
  options?: { monitoringEnv?: 'preview' | 'production' | null }
): Promise<{
  settingsSeeded: number;
  categoriesCreated: number;
  subjectsCreated: number;
  alertRulesCreated: number;
}> {
  // 1. Admin settings (idempotent — never overwrites existing values)
  await seedDefaultAdminSettingsMongo(DEFAULT_MONGO_SETTINGS, { db });
  const settingsSeeded = DEFAULT_MONGO_SETTINGS.length;

  // 2. Curriculum categories & subjects (idempotent by unique slug)
  const catCol = db.collection<CategoryDoc>(MONGO_COLLECTIONS.categories);
  const subjCol = db.collection<SubjectDoc>(MONGO_COLLECTIONS.subjects);
  const now = new Date();
  let categoriesCreated = 0;
  let subjectsCreated = 0;

  for (const cat of DEFAULT_MONGO_CURRICULUM_TAXONOMY) {
    const existingCat = await catCol.findOne({ slug: cat.slug });
    let catId: number;
    if (existingCat) {
      catId = existingCat.id;
    } else {
      catId = await getNextSequenceId(MONGO_COLLECTIONS.categories, { db });
      await catCol.insertOne({
        id: catId,
        name: cat.name,
        slug: cat.slug,
        description: cat.description,
        displayOrder: cat.displayOrder,
        isFeatured: true,
        createdAt: now,
      });
      categoriesCreated += 1;
    }

    for (const subj of cat.subjects) {
      const existingSubj = await subjCol.findOne({ slug: subj.slug });
      if (existingSubj) continue;
      const subjId = await getNextSequenceId(MONGO_COLLECTIONS.subjects, { db });
      await subjCol.insertOne({
        id: subjId,
        categoryId: catId,
        name: subj.name,
        slug: subj.slug,
        description: subj.description,
        createdAt: now,
      });
      subjectsCreated += 1;
    }
  }

  // 3. Default monitoring alert rules (only when valid monitoring environment is supplied)
  let alertRulesCreated = 0;
  if (options?.monitoringEnv === 'preview' || options?.monitoringEnv === 'production') {
    alertRulesCreated = await seedMongoAlertRulesIdempotent(db, options.monitoringEnv);
  }

  return { settingsSeeded, categoriesCreated, subjectsCreated, alertRulesCreated };
}

export interface FreshMongoBootstrapResult {
  dryRun: boolean;
  totalCollectionsRegistered: number;
  collectionsCreated: string[];
  validatorsApplied: string[];
  validatorsUnchanged: string[];
  indexesEnsured: string[];
  countersInitialized: number;
  settingsSeeded: number;
  categoriesCreated: number;
  subjectsCreated: number;
  alertRulesCreated: number;
}

/**
 * Full idempotent initialization for a fresh, empty MongoDB database:
 * - All 47 collections
 * - All 32 `$jsonSchema` validators
 * - All 163 indexes (unique, TTL, partial, compound)
 * - Counter documents initialized (never lowered)
 * - Baseline settings, 7 categories, 44 subjects, and optional monitoring alert rules
 *
 * Defaults to `dryRun: true` unless `{ dryRun: false }` is explicitly passed.
 */
export async function bootstrapFreshMongoDatabase(options?: {
  db?: Db;
  dryRun?: boolean;
  monitoringEnv?: 'preview' | 'production' | null;
}): Promise<FreshMongoBootstrapResult> {
  const dryRun = options?.dryRun !== false;
  const db = options?.db ?? getMongoDb();

  if (dryRun) {
    const valRes = await applyMongoValidators(db, { dryRun: true });
    const idxRes = await ensureMongoIndexes(db, { dryRun: true });
    return {
      dryRun: true,
      totalCollectionsRegistered: ALL_MONGO_COLLECTION_NAMES.length,
      collectionsCreated: [],
      validatorsApplied: valRes.applied,
      validatorsUnchanged: valRes.unchanged,
      indexesEnsured: idxRes.created,
      countersInitialized: 0,
      settingsSeeded: DEFAULT_MONGO_SETTINGS.length,
      categoriesCreated: DEFAULT_MONGO_CURRICULUM_TAXONOMY.length,
      subjectsCreated: DEFAULT_MONGO_CURRICULUM_TAXONOMY.reduce((s, c) => s + c.subjects.length, 0),
      alertRulesCreated: options?.monitoringEnv ? DEFAULT_MONGO_ALERT_RULES.length : 0,
    };
  }

  // 1. Apply validators (creates validated collections if missing)
  const valRes = await applyMongoValidators(db, { dryRun: false });

  // 2. Create any remaining registered collections without validators (so all 47 exist)
  const existingNames = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name)
  );
  const collectionsCreated: string[] = [];
  for (const name of ALL_MONGO_COLLECTION_NAMES) {
    if (!existingNames.has(name)) {
      await db.createCollection(name);
      collectionsCreated.push(name);
      existingNames.add(name);
    }
  }

  // 3. Ensure all 163 indexes (includes unique index preflight)
  const idxRes = await ensureMongoIndexes(db, { dryRun: false });

  // 4. Initialize counter docs idempotently (never lowers existing seq values)
  const countersCol = db.collection<CounterDoc>(MONGO_COLLECTIONS.counters);
  const now = new Date();
  let countersInitialized = 0;
  for (const name of ALL_MONGO_COLLECTION_NAMES) {
    if (name === MONGO_COLLECTIONS.counters || name === MONGO_COLLECTIONS.signupLocks) continue;
    await countersCol.updateOne(
      { _id: name },
      { $setOnInsert: { seq: 0, updatedAt: now } },
      { upsert: true }
    );
    countersInitialized += 1;
  }

  // 5. Seed baseline application data
  const seeded = await seedFreshMongoBaselineData(db, {
    monitoringEnv: options?.monitoringEnv ?? null,
  });

  return {
    dryRun: false,
    totalCollectionsRegistered: ALL_MONGO_COLLECTION_NAMES.length,
    collectionsCreated,
    validatorsApplied: valRes.applied,
    validatorsUnchanged: valRes.unchanged,
    indexesEnsured: idxRes.created,
    countersInitialized,
    ...seeded,
  };
}
