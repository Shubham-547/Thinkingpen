import fs from 'node:fs';
import {
  DEFAULT_MONGO_ALERT_RULES,
  DEFAULT_MONGO_CURRICULUM_TAXONOMY,
  DEFAULT_MONGO_SETTINGS,
} from '../bootstrap.ts';
import { ALL_MONGO_COLLECTION_NAMES } from '../collections.ts';
import { MONGO_INDEX_DEFINITIONS } from '../indexes.ts';
import { MONGO_VALIDATORS } from '../validators.ts';
import { EXPECTED_STAGING_MONGO_DB } from './staging.ts';

/**
 * Safe Fresh MongoDB Staging Verification Workflow (Phase 5D-Fresh).
 *
 * - Strictly offline & non-destructive by default.
 * - Never prints credentials, passwords, or connection URIs.
 * - Never executes live staging writes without separate explicit operator approval.
 */

export interface FreshStagingChecklistItem {
  id: string;
  area: string;
  status: 'OFFLINE_READY' | 'MANUAL_LIVE_STEP' | 'BLOCKED_NEEDS_CREDENTIALS';
  commandOrEndpoint: string;
  requiresLiveWrites: boolean;
  notes: string;
}

export interface FreshStagingVerificationPlan {
  targetDatabase: string;
  backupStatus: 'SKIPPED_NO_FREE_BACKUP';
  liveAtlasConnection: 'NOT_TESTED';
  liveStagingWrites: 'NOT_EXECUTED_REQUIRES_APPROVAL';
  offlineStructuralChecks: {
    collectionsRegistered: number;
    expectedCollections: 47;
    validatorsRegistered: number;
    expectedValidators: 32;
    indexesRegistered: number;
    expectedIndexes: 163;
    defaultSettingsCount: number;
    defaultCategoriesCount: number;
    defaultSubjectsCount: number;
    defaultAlertRulesCount: number;
    pgOnlyMonitoringReturnsRemaining: number;
    allChecksPass: boolean;
  };
  checklist: FreshStagingChecklistItem[];
  recommendedEnvFlagsForMongoOnlyStaging: Record<string, string>;
}

export function buildFreshStagingVerificationPlan(): FreshStagingVerificationPlan {
  const monitoringRouteSrc = fs.existsSync('src/routes/monitoring.ts')
    ? fs.readFileSync('src/routes/monitoring.ts', 'utf8')
    : '';
  const pgOnlyMonitoringReturnsRemaining = (
    monitoringRouteSrc.match(/MONITORING_OPERATION_PG_ONLY/g) || []
  ).length;

  const collectionsRegistered = ALL_MONGO_COLLECTION_NAMES.length;
  const validatorsRegistered = MONGO_VALIDATORS.length;
  const indexesRegistered = MONGO_INDEX_DEFINITIONS.length;
  const defaultSubjectsCount = DEFAULT_MONGO_CURRICULUM_TAXONOMY.reduce(
    (sum, c) => sum + c.subjects.length,
    0
  );

  const allChecksPass =
    collectionsRegistered === 47 &&
    validatorsRegistered === 32 &&
    indexesRegistered === 163 &&
    pgOnlyMonitoringReturnsRemaining === 0;

  const checklist: FreshStagingChecklistItem[] = [
    {
      id: 'atlas-connection',
      area: 'MongoDB Atlas Connection (Read-Only)',
      status: 'BLOCKED_NEEDS_CREDENTIALS',
      commandOrEndpoint: 'npm run migration:staging-validate',
      requiresLiveWrites: false,
      notes: 'Requires rotated staging password in .env.staging.local and IP allowlist entry.',
    },
    {
      id: 'fresh-bootstrap',
      area: 'Fresh Database Initialization (scholarpress_staging)',
      status: 'MANUAL_LIVE_STEP',
      commandOrEndpoint: 'bootstrapFreshMongoDatabase({ dryRun: false, monitoringEnv: "preview" })',
      requiresLiveWrites: true,
      notes: 'Creates all 47 collections, 32 validators, 163 indexes, counters, and baseline seeds.',
    },
    {
      id: 'schema-verification',
      area: 'Verify 47 Collections, 32 Validators, 163 Indexes',
      status: 'OFFLINE_READY',
      commandOrEndpoint: 'listCollections / listIndexes on scholarpress_staging',
      requiresLiveWrites: false,
      notes: 'Registry verified offline; confirm live counts immediately after bootstrap.',
    },
    {
      id: 'auth-registration',
      area: 'Authentication & Registration',
      status: 'MANUAL_LIVE_STEP',
      commandOrEndpoint: 'POST /api/auth/signup/initiate, /verify-otp, /register',
      requiresLiveWrites: true,
      notes: 'Verify signup_locks, pending_signups TTL, unique email/username, 10-digit publicUid.',
    },
    {
      id: 'login-sessions',
      area: 'Login & Sessions',
      status: 'MANUAL_LIVE_STEP',
      commandOrEndpoint: 'POST /api/auth/login, GET /api/auth/me, POST /api/auth/reset-password/*',
      requiresLiveWrites: true,
      notes: 'Verify JWT/Firebase auth, logout revocation, and reset token expiry.',
    },
    {
      id: 'content-publish',
      area: 'Content Upload & Publishing',
      status: 'MANUAL_LIVE_STEP',
      commandOrEndpoint: 'POST /api/creator/contents, PUT /:id, POST /:id/publish, DELETE /:id',
      requiresLiveWrites: true,
      notes: 'Verify draft/publish lifecycle, content_files sizeBytes, cover metadata, soft-delete.',
    },
    {
      id: 'search-catalog',
      area: 'Search & Catalog',
      status: 'MANUAL_LIVE_STEP',
      commandOrEndpoint: 'GET /api/catalog/home, /api/catalog/contents, /api/search, /api/search/suggestions',
      requiresLiveWrites: false,
      notes: 'Verify category counts, cursor pagination, autocomplete, and search history opt-in.',
    },
    {
      id: 'community',
      area: 'Comments, Likes, Bookmarks & Community',
      status: 'MANUAL_LIVE_STEP',
      commandOrEndpoint: 'POST /api/community/likes/:id, /bookmarks/:id, /comments/:id, /reviews/:id, /follow/:id',
      requiresLiveWrites: true,
      notes: 'Verify likes-helper Mongo routing across search/discovery/catalog feeds.',
    },
    {
      id: 'admin-dashboard',
      area: 'Admin Dashboard',
      status: 'MANUAL_LIVE_STEP',
      commandOrEndpoint: 'GET /api/admin/overview, /users, /contents, /settings, /audit-logs',
      requiresLiveWrites: true,
      notes: 'Verify Primary Super Admin protections, settings persistence, moderation, audit logs.',
    },
    {
      id: 'finance-wallet',
      area: 'Finance & Wallet (Test Mode)',
      status: 'MANUAL_LIVE_STEP',
      commandOrEndpoint: 'POST /api/payments/create-order, /verify, /fail, GET /api/payments/receipt/:id',
      requiresLiveWrites: true,
      notes: 'Use Razorpay TEST keys only. Verify exact integer-paise split, wallet credits, refunds, withdrawals.',
    },
    {
      id: 'monitoring-endpoints',
      area: 'All 14 Monitoring Endpoints & Background Collectors',
      status: 'OFFLINE_READY',
      commandOrEndpoint: 'GET /api/admin/monitoring/{overview,resources,users,performance,database,storage,network,services,capacity,alerts,logs} + PATCH/POST alerts',
      requiresLiveWrites: true,
      notes: 'All 14 admin routes and 5 background jobs (rollups, daily user usage, snapshots, alerts, retention) ported to MongoDB.',
    },
    {
      id: 'ssr-seo',
      area: 'SSR & SEO Routes',
      status: 'OFFLINE_READY',
      commandOrEndpoint: 'GET /explore, /categories, /creators, /content/:slug, /creator-profile/:id, /sitemap.xml, /llms.txt, /ai-catalog.json',
      requiresLiveWrites: false,
      notes: 'All 8 SSR/SEO handlers route to MongoDB repositories when catalog/content flags are mongodb.',
    },
  ];

  return {
    targetDatabase: EXPECTED_STAGING_MONGO_DB,
    backupStatus: 'SKIPPED_NO_FREE_BACKUP',
    liveAtlasConnection: 'NOT_TESTED',
    liveStagingWrites: 'NOT_EXECUTED_REQUIRES_APPROVAL',
    offlineStructuralChecks: {
      collectionsRegistered,
      expectedCollections: 47,
      validatorsRegistered,
      expectedValidators: 32,
      indexesRegistered,
      expectedIndexes: 163,
      defaultSettingsCount: DEFAULT_MONGO_SETTINGS.length,
      defaultCategoriesCount: DEFAULT_MONGO_CURRICULUM_TAXONOMY.length,
      defaultSubjectsCount,
      defaultAlertRulesCount: DEFAULT_MONGO_ALERT_RULES.length,
      pgOnlyMonitoringReturnsRemaining,
      allChecksPass,
    },
    checklist,
    recommendedEnvFlagsForMongoOnlyStaging: {
      DB_AUTH_BACKEND: 'mongodb',
      DB_CATALOG_BACKEND: 'mongodb',
      DB_CONTENT_BACKEND: 'mongodb',
      DB_SEARCH_BACKEND: 'mongodb',
      DB_COMMUNITY_BACKEND: 'mongodb',
      DB_ADMIN_BACKEND: 'mongodb',
      DB_FINANCE_BACKEND: 'mongodb',
      DB_ANALYTICS_BACKEND: 'mongodb',
      DB_DISCOVERY_BACKEND: 'mongodb',
      DB_MONITORING_BACKEND: 'mongodb',
      MONITORING_ENV: 'preview',
    },
  };
}
