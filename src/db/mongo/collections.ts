/**
 * Centralized MongoDB Collection Registry & Metadata
 *
 * Mirrors all 45 verified PostgreSQL tables from src/db/schema.ts
 * plus 2 lightweight coordination collections (`counters`, `signup_locks`).
 * Total: 47 collections.
 *
 * Defining constants here NEVER creates collections on MongoDB Atlas.
 */

export const MONGO_COLLECTIONS = {
  // Infrastructure / coordination (2)
  counters: 'counters',
  signupLocks: 'signup_locks',

  // Users, Profiles & Auth (6)
  users: 'users',
  userProfiles: 'user_profiles',
  creatorProfiles: 'creator_profiles',
  pendingSignups: 'pending_signups',
  authTokens: 'auth_tokens',
  passwordResetTokens: 'password_reset_tokens',

  // Catalog & Content (6)
  categories: 'categories',
  subjects: 'subjects',
  contents: 'contents',
  contentFiles: 'content_files',
  contentTags: 'content_tags',
  copyrightDeclarations: 'copyright_declarations',

  // Payments, Wallets & Finance (6)
  payments: 'payments',
  purchases: 'purchases',
  commissionRecords: 'commission_records',
  creatorWallets: 'creator_wallets',
  withdrawals: 'withdrawals',
  transactions: 'transactions',

  // Community & Engagement (7)
  bookmarks: 'bookmarks',
  likes: 'likes',
  comments: 'comments',
  reviews: 'reviews',
  followers: 'followers',
  notifications: 'notifications',
  reports: 'reports',

  // Search, Tracking & Analytics (9)
  contentEmbeddings: 'content_embeddings',
  userSearchHistory: 'user_search_history',
  videoWatchProgress: 'video_watch_progress',
  recommendationEvents: 'recommendation_events',
  contentDownloads: 'content_downloads',
  contentViewEvents: 'content_view_events',
  contentViewSessions: 'content_view_sessions',
  userActivitySessions: 'user_activity_sessions',
  userDailyVisits: 'user_daily_visits',

  // Admin, Governance & History (5)
  adminSettings: 'admin_settings',
  auditLogs: 'audit_logs',
  contactMessages: 'contact_messages',
  deletedAccountLogs: 'deleted_account_logs',
  creatorContentHistory: 'creator_content_history',

  // Server & Infrastructure Monitoring (6)
  monitoringSystemSnapshots: 'monitoring_system_snapshots',
  monitoringTelemetryRollups: 'monitoring_telemetry_rollups',
  monitoringUserDailyUsage: 'monitoring_user_daily_usage',
  monitoringAlertRules: 'monitoring_alert_rules',
  monitoringAlertEvents: 'monitoring_alert_events',
  monitoringLogs: 'monitoring_logs',
} as const;

export type MongoCollectionKey = keyof typeof MONGO_COLLECTIONS;
export type MongoCollectionName = (typeof MONGO_COLLECTIONS)[MongoCollectionKey];

export const ALL_MONGO_COLLECTION_NAMES: readonly MongoCollectionName[] = Object.values(
  MONGO_COLLECTIONS
);

/**
 * Ownership and PostgreSQL source table mapping for auditability and data migration.
 */
export const MONGO_COLLECTION_METADATA: Readonly<
  Record<
    MongoCollectionName,
    {
      pgSourceTable: string | null;
      domain:
        | 'infrastructure'
        | 'auth'
        | 'catalog'
        | 'payments'
        | 'community'
        | 'search_analytics'
        | 'admin'
        | 'monitoring';
      dataClass: 'application' | 'system';
      usesIntegerSequenceId: boolean;
    }
  >
> = {
  counters: { pgSourceTable: null, domain: 'infrastructure', dataClass: 'system', usesIntegerSequenceId: false },
  signup_locks: { pgSourceTable: null, domain: 'infrastructure', dataClass: 'system', usesIntegerSequenceId: false },

  users: { pgSourceTable: 'users', domain: 'auth', dataClass: 'application', usesIntegerSequenceId: true },
  user_profiles: { pgSourceTable: 'user_profiles', domain: 'auth', dataClass: 'application', usesIntegerSequenceId: true },
  creator_profiles: { pgSourceTable: 'creator_profiles', domain: 'auth', dataClass: 'application', usesIntegerSequenceId: true },
  pending_signups: { pgSourceTable: 'pending_signups', domain: 'auth', dataClass: 'system', usesIntegerSequenceId: true },
  auth_tokens: { pgSourceTable: 'auth_tokens', domain: 'auth', dataClass: 'system', usesIntegerSequenceId: true },
  password_reset_tokens: { pgSourceTable: 'password_reset_tokens', domain: 'auth', dataClass: 'system', usesIntegerSequenceId: true },

  categories: { pgSourceTable: 'categories', domain: 'catalog', dataClass: 'application', usesIntegerSequenceId: true },
  subjects: { pgSourceTable: 'subjects', domain: 'catalog', dataClass: 'application', usesIntegerSequenceId: true },
  contents: { pgSourceTable: 'contents', domain: 'catalog', dataClass: 'application', usesIntegerSequenceId: true },
  content_files: { pgSourceTable: 'content_files', domain: 'catalog', dataClass: 'application', usesIntegerSequenceId: true },
  content_tags: { pgSourceTable: 'content_tags', domain: 'catalog', dataClass: 'application', usesIntegerSequenceId: true },
  copyright_declarations: { pgSourceTable: 'copyright_declarations', domain: 'catalog', dataClass: 'application', usesIntegerSequenceId: true },

  payments: { pgSourceTable: 'payments', domain: 'payments', dataClass: 'application', usesIntegerSequenceId: true },
  purchases: { pgSourceTable: 'purchases', domain: 'payments', dataClass: 'application', usesIntegerSequenceId: true },
  commission_records: { pgSourceTable: 'commission_records', domain: 'payments', dataClass: 'application', usesIntegerSequenceId: true },
  creator_wallets: { pgSourceTable: 'creator_wallets', domain: 'payments', dataClass: 'application', usesIntegerSequenceId: true },
  withdrawals: { pgSourceTable: 'withdrawals', domain: 'payments', dataClass: 'application', usesIntegerSequenceId: true },
  transactions: { pgSourceTable: 'transactions', domain: 'payments', dataClass: 'application', usesIntegerSequenceId: true },

  bookmarks: { pgSourceTable: 'bookmarks', domain: 'community', dataClass: 'application', usesIntegerSequenceId: true },
  likes: { pgSourceTable: 'likes', domain: 'community', dataClass: 'application', usesIntegerSequenceId: true },
  comments: { pgSourceTable: 'comments', domain: 'community', dataClass: 'application', usesIntegerSequenceId: true },
  reviews: { pgSourceTable: 'reviews', domain: 'community', dataClass: 'application', usesIntegerSequenceId: true },
  followers: { pgSourceTable: 'followers', domain: 'community', dataClass: 'application', usesIntegerSequenceId: true },
  notifications: { pgSourceTable: 'notifications', domain: 'community', dataClass: 'application', usesIntegerSequenceId: true },
  reports: { pgSourceTable: 'reports', domain: 'community', dataClass: 'application', usesIntegerSequenceId: true },

  content_embeddings: { pgSourceTable: 'content_embeddings', domain: 'search_analytics', dataClass: 'system', usesIntegerSequenceId: true },
  user_search_history: { pgSourceTable: 'user_search_history', domain: 'search_analytics', dataClass: 'application', usesIntegerSequenceId: true },
  video_watch_progress: { pgSourceTable: 'video_watch_progress', domain: 'search_analytics', dataClass: 'application', usesIntegerSequenceId: true },
  recommendation_events: { pgSourceTable: 'recommendation_events', domain: 'search_analytics', dataClass: 'system', usesIntegerSequenceId: true },
  content_downloads: { pgSourceTable: 'content_downloads', domain: 'search_analytics', dataClass: 'system', usesIntegerSequenceId: true },
  content_view_events: { pgSourceTable: 'content_view_events', domain: 'search_analytics', dataClass: 'system', usesIntegerSequenceId: true },
  content_view_sessions: { pgSourceTable: 'content_view_sessions', domain: 'search_analytics', dataClass: 'system', usesIntegerSequenceId: true },
  user_activity_sessions: { pgSourceTable: 'user_activity_sessions', domain: 'search_analytics', dataClass: 'system', usesIntegerSequenceId: true },
  user_daily_visits: { pgSourceTable: 'user_daily_visits', domain: 'search_analytics', dataClass: 'system', usesIntegerSequenceId: true },

  admin_settings: { pgSourceTable: 'admin_settings', domain: 'admin', dataClass: 'system', usesIntegerSequenceId: true },
  audit_logs: { pgSourceTable: 'audit_logs', domain: 'admin', dataClass: 'system', usesIntegerSequenceId: true },
  contact_messages: { pgSourceTable: 'contact_messages', domain: 'admin', dataClass: 'application', usesIntegerSequenceId: true },
  deleted_account_logs: { pgSourceTable: 'deleted_account_logs', domain: 'admin', dataClass: 'system', usesIntegerSequenceId: true },
  creator_content_history: { pgSourceTable: 'creator_content_history', domain: 'admin', dataClass: 'application', usesIntegerSequenceId: true },

  monitoring_system_snapshots: { pgSourceTable: 'monitoring_system_snapshots', domain: 'monitoring', dataClass: 'system', usesIntegerSequenceId: true },
  monitoring_telemetry_rollups: { pgSourceTable: 'monitoring_telemetry_rollups', domain: 'monitoring', dataClass: 'system', usesIntegerSequenceId: true },
  monitoring_user_daily_usage: { pgSourceTable: 'monitoring_user_daily_usage', domain: 'monitoring', dataClass: 'system', usesIntegerSequenceId: true },
  monitoring_alert_rules: { pgSourceTable: 'monitoring_alert_rules', domain: 'monitoring', dataClass: 'system', usesIntegerSequenceId: true },
  monitoring_alert_events: { pgSourceTable: 'monitoring_alert_events', domain: 'monitoring', dataClass: 'system', usesIntegerSequenceId: true },
  monitoring_logs: { pgSourceTable: 'monitoring_logs', domain: 'monitoring', dataClass: 'system', usesIntegerSequenceId: true },
};
