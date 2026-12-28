# ScholarPress — Production Backup & Disaster Recovery Runbook

> **IMPORTANT DISCLAIMER — DOCUMENTATION ONLY**
>
> The existence of this runbook **does not mean backups, point-in-time recovery (PITR), or snapshot schedules are currently enabled** on MongoDB Atlas. At the time this document was created, production Atlas backup settings were **not accessible or verified** from the development workspace. Operators **must** enable, confirm, and periodically test backups directly in MongoDB Atlas before launching production traffic.

---

## 1. Architecture Scope

ScholarPress runs strictly on **MongoDB** (47 registered collections in `src/db/mongo/collections.ts`, 32 with `$jsonSchema` validators, and 163 managed indexes). Multi-document financial operations (payment settlement, commission splits, wallet credits, refunds, withdrawals) require a **MongoDB Replica Set or Sharded Cluster** supporting snapshot read concern and majority write concern (`w: "majority"`).

Critical collection domains:
- **Infrastructure:** `counters`, `signup_locks`
- **Users & Auth:** `users`, `user_profiles`, `creator_profiles`, `pending_signups`, `auth_tokens`, `password_reset_tokens`
- **Catalog:** `categories`, `subjects`, `contents`, `content_files`, `content_tags`, `copyright_declarations`
- **Payments & Financial Ledger:** `payments`, `purchases`, `commission_records`, `creator_wallets`, `withdrawals`, `transactions`
- **Community:** `bookmarks`, `likes`, `comments`, `reviews`, `followers`, `notifications`, `reports`
- **Search & Analytics:** `content_embeddings`, `user_search_history`, `video_watch_progress`, `recommendation_events`, `content_downloads`, `content_view_events`, `content_view_sessions`, `user_activity_sessions`, `user_daily_visits`
- **Admin & Governance:** `admin_settings`, `audit_logs`, `contact_messages`, `deleted_account_logs`, `creator_content_history`
- **Monitoring:** `monitoring_system_snapshots`, `monitoring_telemetry_rollups`, `monitoring_user_daily_usage`, `monitoring_alert_rules`, `monitoring_alert_events`, `monitoring_logs`

Object storage assets (PDFs, images, videos, avatars) stored in S3/R2 are **not** inside MongoDB snapshots and require separate bucket versioning / lifecycle / backup policies in your object storage provider.

---

## 2. MongoDB Atlas Backup Configuration Requirements

Before accepting production users or payments, verify the following in **MongoDB Atlas**:

1. **Environment Isolation:** Production runs on a dedicated Atlas cluster (or strictly isolated database + dedicated user) separate from `scholarpress_staging` (`cluster.xx1q0mc.mongodb.net`).
2. **Cluster Tier:** Use a dedicated replica-set tier (M10+ recommended for production Cloud Backup and PITR). Shared/M0 tiers do not support Atlas Continuous Cloud Backup or Point-in-Time Restore.
3. **Cloud Backup Enabled:** Confirm **Cloud Backup** is toggled **ON** for the production cluster under *Cluster → Backup*.
4. **Least-Privilege Access:** Separate the runtime application DB user (`readWrite` on the production database only) from backup/restore operator roles.
5. **Cross-Region Copy (Recommended):** Configure encrypted snapshot copies to a secondary region if regional disaster tolerance is required.
6. **Encryption:** Verify encryption at rest is enabled for snapshots and Atlas backups.

---

## 3. Recommended Backup Frequency & Retention Policy

Configure these minimums in Atlas *Backup Policy* (adjust upward for compliance/business needs):

| Snapshot Tier | Frequency | Minimum Retention | Purpose |
|---|---|---|---|
| **Hourly** | Every 6 hours (or 1 hour for high-value finance traffic) | 2 days | Rapid recovery from bad deploys or accidental writes |
| **Daily** | Once per day | 7–14 days | Day-level recovery & audit review |
| **Weekly** | Once per week | 4–8 weeks | Medium-term regression recovery |
| **Monthly** | Once per month | 12 months | Financial reconciliation & compliance history |

Suggested target objectives (confirm with stakeholders):
- **RPO (Recovery Point Objective):** `<= 5 minutes` with Continuous Cloud Backup / PITR enabled (or `<= 6 hours` snapshot-only).
- **RTO (Recovery Time Objective):** `<= 60 minutes` to restore into an isolated cluster, validate integrity, and cut over.

---

## 4. Point-in-Time Recovery (PITR) Requirements

Where supported by the Atlas cluster tier (M10+):
1. Enable **Continuous Cloud Backup** (oplog-based PITR).
2. Confirm the PITR restore window covers at least **7 days** (or minimum supported window matching your policy).
3. Record exact UTC timestamps before any risky release, bulk cleanup, or index/validator maintenance.
4. For payment/financial incidents, prefer restoring to the **exact UTC second immediately prior** to the faulty write, then reconcile subsequent captured Razorpay transactions from the Razorpay Dashboard/API.

---

## 5. Restore Procedure into an Isolated Database

> **NEVER restore directly over the active production cluster or database without first restoring to an isolated target and completing verification.**

1. **Provision Isolated Restore Target:**
   - Create a temporary isolated Atlas cluster (or dedicated isolated non-production database name such as `scholarpress_restore_YYYYMMDD`).
   - Do **not** name it `scholarpress_staging` and do **not** point live Render production traffic at it yet.
2. **Initiate Restore in Atlas:**
   - Open *Atlas → Production Cluster → Backup → Snapshots* (or *Restore to Point in Time*).
   - Select **Restore to another cluster** and choose the isolated cluster.
   - Record snapshot ID, snapshot UTC timestamp, and target cluster hostname (never paste full URIs with passwords into tickets or logs).
3. **Restrict Access:**
   - Ensure the isolated cluster has a temporary operator IP allowlist and dedicated temporary credentials.
4. **Verify Application Boot Against Isolated Target (Read-Only / Maintenance Mode):**
   - Run verification queries against the isolated DB before changing any production Render variable.
   - Confirm `GET /api/health?check=db` returns HTTP `200` with `db.mongoOk: true`.
5. **Logical Export/Import Alternative (Only If Needed):**
   - If using `mongodump` / `mongorestore` for selective collection inspection, always run with `--gzip`, read from the isolated restore cluster, and validate counts and indexes after restoring.

---

## 6. Index, Counter & Validator Verification

After restoring into the isolated database, verify schema integrity **before** any cutover:

1. **Collection Presence:** Confirm all **47** registered collections exist (matching `src/db/mongo/collections.ts`).
2. **Indexes:** Compare `db.getCollection(name).getIndexes()` on critical collections against `src/db/mongo/indexes.ts` (unique indexes on `users.emailLower`, `users.publicUid`, `payments.idempotencyKey`, `payments.providerOrderId`, `purchases` unique user+content, TTL indexes on `pending_signups` / `password_reset_tokens`).
3. **Schema Validators:** Confirm `$jsonSchema` validators match `src/db/mongo/validators.ts` via `db.getCollectionInfos({ name })`. Note: `bootstrapFreshMongoDatabase({ dryRun: true })` can inspect schema drift without mutating data.
4. **Sequence Counters:** Verify every document in `counters` has `seq >= max(id)` of its corresponding collection so new writes never collide on duplicate integer `id` values.
5. **Document Counts:** Compare baseline document counts for `users`, `contents`, `content_files`, `payments`, `purchases`, `commission_records`, `creator_wallets`, `withdrawals`, and `transactions` against pre-incident monitoring metrics.

---

## 7. Financial Ledger Reconciliation

Because ScholarPress stores money as **integer paise** and settles atomically inside MongoDB transactions, perform the following reconciliation on the isolated restored DB before reopening paid checkout:

1. **Captured Payments vs. Purchases:**
   - Every `payments` doc with `status: "captured"` must have a corresponding `purchases` entitlement doc referencing the same `paymentId`, `userId`, and `contentId`.
2. **Captured Payments vs. Commission Records:**
   - Every captured payment must have one `commission_records` entry where `grossPaise === platformCommissionPaise + creatorEarningsPaise` (and equals `payments.amountPaise`).
3. **Refund Reversals:**
   - Every `payments` doc with `status: "refunded"` must have its corresponding purchase revoked/refunded and matching reversal entries in `transactions`.
   - Flag any payment stuck in `refundState: "gateway_unknown"` or `requiresManualReview: true` for manual Razorpay Dashboard review before retrying refunds.
4. **Creator Wallet Balances:**
   - Recompute net ledger credits minus completed/pending withdrawals minus refund reversals per `creatorId` from `transactions` and confirm agreement with `creator_wallets`.
   - Confirm no negative `availableBalancePaise` or impossible wallet states exist.
5. **Cross-Check External Gateway (If Restoring to an Earlier Point in Time):**
   - Query Razorpay Dashboard for all `captured` / `refunded` events occurring **after** the restored snapshot timestamp so no paid order is lost or double-refunded.
6. **Object Storage Cross-Check:**
   - Spot-check `content_files` (`storageProvider: "s3"`) keys exist in the production S3/R2 bucket and confirm no orphan deletions occurred.

---

## 8. Application Rollback Procedure

If a production deployment causes regressions without database corruption:

1. **Pause Risky Traffic / Check Health:** Inspect `/api/health?check=db` and server logs for the failing deploy's `X-Request-Id` correlations (without exposing secrets).
2. **Roll Back Render Service:**
   - In *Render Dashboard → scholarpress → Deploys*, trigger **Rollback** to the last verified healthy deploy commit.
   - Verify the rolled-back build completes cleanly with `npm ci --include=dev --legacy-peer-deps && npm run build`.
3. **Verify Compatibility:**
   - Confirm no irreversible schema/validator changes were introduced by the failed release.
   - Verify `GET /api/health` (`200`) and `GET /api/health?check=db` (`200`, `mongoOk: true`).
4. **Verify Critical User Flows:**
   - Public catalog / free content browsing
   - Native email/password sign-in & session validation
   - Creator storage readiness (S3/R2 configured)
   - Payment config endpoint (`GET /api/payments/config` confirms live mode when enabled, or safe disabled state)
5. **Post-Incident Review:** Record incident timeline, root cause, affected IDs (no PII/secrets), and follow-up actions.

---

## 9. Recovery Verification Checklist

Use this checklist for every restore drill and real disaster recovery event:

- [ ] Isolated restore target created (production untouched during verification)
- [ ] Snapshot ID / PITR UTC timestamp and operator recorded
- [ ] All 47 MongoDB collections present
- [ ] Indexes verified against `src/db/mongo/indexes.ts`
- [ ] `$jsonSchema` validators verified against `src/db/mongo/validators.ts`
- [ ] All `counters.seq` values verified `>= max(id)` for every collection
- [ ] Financial ledger reconciled (`payments` ↔ `purchases` ↔ `commission_records` ↔ `creator_wallets` ↔ `transactions`)
- [ ] Any post-snapshot Razorpay captured/refunded events reconciled with Razorpay Dashboard
- [ ] Any `gateway_unknown` / `requiresManualReview` refunds reviewed manually
- [ ] S3/R2 object storage availability spot-checked against `content_files`
- [ ] Mandatory production env vars verified (`DB_BACKEND=mongodb`, `MONGODB_URI`, `MONGODB_DB_NAME`, `SESSION_SECRET`, `APP_BASE_URL`, `ALLOWED_ORIGINS`)
- [ ] `GET /api/health` and `GET /api/health?check=db` both return HTTP `200`
- [ ] Auth, free content, paid checkout (if enabled), email OTP (if enabled), and creator upload (if enabled) smoke-tested
- [ ] Temporary restore credentials revoked after recovery/drill completion
- [ ] Reminder confirmed: Atlas Cloud Backup and PITR remain actively enabled and healthy after cutover
