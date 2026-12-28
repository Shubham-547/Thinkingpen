import crypto from 'node:crypto';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { MongoConfigError } from '../config.ts';
import { getNextSequenceId } from '../counters.ts';
import { withMongoTransaction } from '../transactions.ts';
import { assertPositiveIntId, assertSafeString } from '../validators.ts';
import type {
  AuditLogDoc,
  AuthTokenDoc,
  CreatorProfileDoc,
  CreatorWalletDoc,
  DeletedAccountLogDoc,
  NotificationDoc,
  PasswordResetTokenDoc,
  PendingSignupDoc,
  SignupLockDoc,
  UserDoc,
  UserProfileDoc,
  UserRole,
} from '../types.ts';

/**
 * MongoDB Auth & Sessions Repository (STEP 3 — Sub-Phase A)
 *
 * Implements all Authentication, OTP Signup, Password Reset, Firebase User Sync,
 * Session Validation, and Identity operations using the official MongoDB driver
 * with dual integer IDs and multi-document ACID transactions.
 *
 * Cross-Module Boundary Note (STEP 4):
 * - `creator_wallets` and `purchases` belong to STEP 4 and are NOT written or
 *   queried inside this repository. An optional `onCreatorCreated` hook allows
 *   a future STEP 4 integration without coupling Sub-Phase A to financial modules.
 */

export interface AuthUserRecord {
  id: number;
  uid: string;
  publicUid: string | null;
  username: string | null;
  email: string;
  passwordHash: string | null;
  name: string;
  role: string;
  status: string;
  blockedReason: string | null;
  blockedUntil: Date | null;
  blockedAt: Date | null;
  blockedBy: number | null;
  emailVerified: boolean;
  avatarUrl: string | null;
  bio: string | null;
  sessionVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthRepoDeps {
  db?: Db;
  client?: MongoClient;
  superAdminEmail?: string;
}

export const OTP_MAX_ATTEMPTS_LIMIT = 5;
export const OTP_RECENT_WINDOW_LIMIT = 5;
export const OTP_COOLDOWN_MS = 15 * 1000;
export const RESET_RECENT_WINDOW_LIMIT = 6;

function isSuperAdmin(email: string | null | undefined, override?: string): boolean {
  const target = (override !== undefined ? override : process.env.ADMIN_EMAIL || '')
    .toLowerCase()
    .trim();
  if (!target) return false;
  const candidate = String(email || '').toLowerCase().trim();
  if (!candidate) return false;
  return candidate === target;
}

function normalizeEmail(raw: string): string {
  return assertSafeString(raw, 'email').trim().toLowerCase();
}

function normalizeHandle(raw: string): string {
  return assertSafeString(raw, 'username').trim().replace(/^@+/, '').toLowerCase();
}

function isDuplicateKeyError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 11000);
}

/**
 * Strips internal MongoDB fields (`_id`, `emailLower`, `usernameLower`) and
 * returns the exact public/internal `DbUser` shape expected by middleware & routes.
 */
export function mapUserDocToAuthUser(doc: UserDoc): AuthUserRecord {
  return {
    id: doc.id,
    uid: doc.uid,
    publicUid: doc.publicUid ?? null,
    username: doc.username ?? null,
    email: doc.email,
    passwordHash: doc.passwordHash ?? null,
    name: doc.name,
    role: doc.role,
    status: doc.status,
    blockedReason: doc.blockedReason ?? null,
    blockedUntil: doc.blockedUntil ?? null,
    blockedAt: doc.blockedAt ?? null,
    blockedBy: doc.blockedBy ?? null,
    emailVerified: Boolean(doc.emailVerified),
    avatarUrl: doc.avatarUrl ?? null,
    bio: doc.bio ?? null,
    sessionVersion: doc.sessionVersion ?? 1,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Replaces PostgreSQL `pg_advisory_xact_lock(hashtext('signup:' + email))`
 * inside an active MongoDB transaction to serialize concurrent OTP operations per email.
 */
async function acquirePerEmailSignupLock(
  emailLower: string,
  session: ClientSession,
  db?: Db
): Promise<void> {
  const locks = getMongoCollection<SignupLockDoc>(MONGO_COLLECTIONS.signupLocks, db);
  await locks.findOneAndUpdate(
    { _id: `signup:${emailLower}` },
    { $inc: { version: 1 }, $set: { updatedAt: new Date() } },
    { upsert: true, returnDocument: 'after', session }
  );
}

// ===== Identity Helpers =====

export async function generateUnique10DigitUidMongo(
  deps: AuthRepoDeps = {},
  session?: ClientSession
): Promise<string> {
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const opt = session ? { session } : undefined;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const candidate = String(crypto.randomInt(1_000_000_000, 10_000_000_000));
    const existing = await users.findOne({ publicUid: candidate }, { ...opt, projection: { id: 1 } });
    if (!existing) return candidate;
  }
  const fallback = `${Date.now()}`.slice(-6) + String(crypto.randomInt(1000, 10000));
  return fallback.slice(0, 10).padStart(10, '1');
}

export async function isUsernameTakenMongo(
  rawUsername: string,
  excludeUserId?: number,
  deps: AuthRepoDeps = {},
  session?: ClientSession
): Promise<boolean> {
  const clean = normalizeHandle(rawUsername);
  if (!clean) return false;
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const filter: Record<string, unknown> = { usernameLower: clean };
  if (excludeUserId !== undefined) {
    filter.id = { $ne: assertPositiveIntId(excludeUserId, 'excludeUserId') };
  }
  const existing = await users.findOne(filter, {
    ...(session ? { session } : {}),
    projection: { id: 1 },
  });
  return Boolean(existing);
}

export async function backfillMissingPublicUidsMongo(deps: AuthRepoDeps = {}): Promise<number> {
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const missing = await users
    .find({ $or: [{ publicUid: null }, { publicUid: { $exists: false } }] }, { projection: { id: 1 } })
    .toArray();
  let updatedCount = 0;
  for (const row of missing) {
    const publicUid = await generateUnique10DigitUidMongo(deps);
    await users.updateOne(
      { id: row.id, $or: [{ publicUid: null }, { publicUid: { $exists: false } }] },
      { $set: { publicUid, updatedAt: new Date() } }
    );
    updatedCount += 1;
  }
  return updatedCount;
}

// ===== User Lookups & Session Helpers =====

export async function findUserByIdMongo(
  userId: number,
  deps: AuthRepoDeps = {}
): Promise<AuthUserRecord | null> {
  const id = assertPositiveIntId(userId, 'userId');
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const doc = await users.findOne({ id });
  return doc ? mapUserDocToAuthUser(doc) : null;
}

export async function findUserByEmailMongo(
  email: string,
  deps: AuthRepoDeps = {}
): Promise<AuthUserRecord | null> {
  const emailLower = normalizeEmail(email);
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const doc = await users.findOne({ emailLower });
  return doc ? mapUserDocToAuthUser(doc) : null;
}

export async function findUserByLoginIdentifierMongo(
  rawIdentifier: string,
  deps: AuthRepoDeps = {}
): Promise<AuthUserRecord | null> {
  const clean = assertSafeString(rawIdentifier, 'identifier').trim();
  const identifierLower = clean.toLowerCase();
  const usernameCandidate = identifierLower.replace(/^@+/, '');
  const isNumericUid = /^\d{6,16}$/.test(clean);
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);

  let filter: Record<string, unknown>;
  if (clean.includes('@') && !clean.startsWith('@')) {
    filter = { emailLower: identifierLower };
  } else if (isNumericUid) {
    filter = { $or: [{ publicUid: clean }, { usernameLower: usernameCandidate }] };
  } else {
    filter = { $or: [{ usernameLower: usernameCandidate }, { emailLower: identifierLower }] };
  }

  const doc = await users.findOne(filter);
  return doc ? mapUserDocToAuthUser(doc) : null;
}

export async function findLatestDeletedAccountLogByEmailMongo(
  email: string,
  deps: AuthRepoDeps = {}
): Promise<{ reason: string; deletedAt: Date; deletedUserEmail: string } | null> {
  const emailLower = normalizeEmail(email);
  const logs = getMongoCollection<DeletedAccountLogDoc>(MONGO_COLLECTIONS.deletedAccountLogs, deps.db);
  const escaped = emailLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const doc = await logs.findOne(
    { deletedUserEmail: { $regex: `^${escaped}$`, $options: 'i' } },
    { sort: { deletedAt: -1 } }
  );
  if (!doc) return null;
  return {
    reason: doc.reason,
    deletedAt: doc.deletedAt,
    deletedUserEmail: doc.deletedUserEmail,
  };
}

export async function autoUnblockUserIfExpiredMongo(
  user: AuthUserRecord,
  deps: AuthRepoDeps = {}
): Promise<AuthUserRecord> {
  if (
    (user.status === 'blocked' || user.status === 'suspended') &&
    user.blockedUntil &&
    new Date(user.blockedUntil).getTime() <= Date.now()
  ) {
    const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
    const updated = await users.findOneAndUpdate(
      { id: user.id },
      {
        $set: {
          status: 'active',
          blockedReason: null,
          blockedUntil: null,
          blockedAt: null,
          blockedBy: null,
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );
    return updated ? mapUserDocToAuthUser(updated) : {
      ...user,
      status: 'active',
      blockedReason: null,
      blockedUntil: null,
      blockedAt: null,
      blockedBy: null,
    };
  }
  return user;
}

export async function healAuthUserRecordMongo(
  user: AuthUserRecord,
  deps: AuthRepoDeps = {}
): Promise<AuthUserRecord> {
  const isPrimary = isSuperAdmin(user.email, deps.superAdminEmail);
  const needsHeal =
    (isPrimary && (user.role !== 'admin' || user.status !== 'active')) || !user.publicUid;
  if (!needsHeal) return user;

  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const nextPublicUid = user.publicUid || (await generateUnique10DigitUidMongo(deps));
  const patch: Record<string, unknown> = {
    publicUid: nextPublicUid,
    role: isPrimary ? 'admin' : user.role,
    status: isPrimary ? 'active' : user.status,
    updatedAt: new Date(),
  };
  if (isPrimary) {
    patch.blockedReason = null;
    patch.blockedUntil = null;
    patch.blockedAt = null;
    patch.blockedBy = null;
  }

  const updated = await users.findOneAndUpdate(
    { id: user.id },
    { $set: patch },
    { returnDocument: 'after' }
  );
  return updated ? mapUserDocToAuthUser(updated) : { ...user, publicUid: nextPublicUid };
}

export async function getOrCreateFirebaseUserMongo(
  params: { uid: string; email: string; name?: string; picture?: string },
  deps: AuthRepoDeps = {}
): Promise<AuthUserRecord> {
  const cleanEmail = normalizeEmail(params.email);
  const displayName = params.name?.trim() || cleanEmail.split('@')[0];
  const isPrimary = isSuperAdmin(cleanEmail, deps.superAdminEmail);
  const desiredRole: UserRole = isPrimary ? 'admin' : 'user';
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);

  const byEmailDoc = await users.findOne({ emailLower: cleanEmail });
  if (byEmailDoc) {
    const checked = await autoUnblockUserIfExpiredMongo(mapUserDocToAuthUser(byEmailDoc), deps);
    const nextRole = isPrimary ? 'admin' : checked.role;
    const nextStatus = isPrimary ? 'active' : checked.status;
    const nextAvatar = checked.avatarUrl || params.picture || null;

    const needsUpdate =
      checked.uid !== params.uid ||
      !checked.publicUid ||
      !checked.emailVerified ||
      checked.role !== nextRole ||
      checked.status !== nextStatus ||
      checked.avatarUrl !== nextAvatar;

    if (!needsUpdate) return checked;

    const nextPublicUid = checked.publicUid || (await generateUnique10DigitUidMongo(deps));
    const patch: Record<string, unknown> = {
      uid: params.uid,
      publicUid: nextPublicUid,
      emailVerified: true,
      avatarUrl: nextAvatar,
      role: nextRole,
      status: nextStatus,
      updatedAt: new Date(),
    };
    if (isPrimary) {
      patch.blockedReason = null;
      patch.blockedUntil = null;
      patch.blockedAt = null;
      patch.blockedBy = null;
    }
    const updated = await users.findOneAndUpdate(
      { id: checked.id },
      { $set: patch },
      { returnDocument: 'after' }
    );
    return updated ? mapUserDocToAuthUser(updated) : { ...checked, ...patch } as AuthUserRecord;
  }

  const now = new Date();
  const nextId = await getNextSequenceId(MONGO_COLLECTIONS.users, { db: deps.db });
  const publicUid = await generateUnique10DigitUidMongo(deps);
  const doc: UserDoc = {
    id: nextId,
    uid: params.uid,
    publicUid,
    username: null,
    usernameLower: null,
    email: cleanEmail,
    emailLower: cleanEmail,
    passwordHash: null,
    name: displayName,
    role: desiredRole,
    status: 'active',
    blockedReason: null,
    blockedUntil: null,
    blockedAt: null,
    blockedBy: null,
    emailVerified: true,
    avatarUrl: params.picture || null,
    bio: null,
    sessionVersion: 1,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await users.insertOne(doc);
    return mapUserDocToAuthUser(doc);
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const existing = await users.findOne({ $or: [{ uid: params.uid }, { emailLower: cleanEmail }] });
      if (existing) return mapUserDocToAuthUser(existing);
    }
    throw err;
  }
}

export async function ensureUserProfileExistsMongo(
  userId: number,
  deps: AuthRepoDeps = {}
): Promise<UserProfileDoc> {
  const id = assertPositiveIntId(userId, 'userId');
  const profiles = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, deps.db);
  const existing = await profiles.findOne({ userId: id });
  if (existing) return existing;

  const newProfileId = await getNextSequenceId(MONGO_COLLECTIONS.userProfiles, { db: deps.db });
  const now = new Date();
  const doc: UserProfileDoc = {
    id: newProfileId,
    userId: id,
    headline: null,
    institution: null,
    location: null,
    state: null,
    country: null,
    occupationRole: null,
    gender: null,
    dateOfBirth: null,
    profileCompleted: false,
    languagePreference: 'English',
    websiteUrl: null,
    socialLinks: null,
    personalizationEnabled: true,
    updatedAt: now,
  };
  try {
    await profiles.insertOne(doc);
    const { _id: _omit, ...clean } = doc;
    return clean as UserProfileDoc;
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const retry = await profiles.findOne({ userId: id });
      if (retry) {
        const { _id: _omit, ...clean } = retry;
        return clean as UserProfileDoc;
      }
    }
    throw err;
  }
}

export async function ensureUserPublicUidMongo(
  userId: number,
  deps: AuthRepoDeps = {}
): Promise<string> {
  const id = assertPositiveIntId(userId, 'userId');
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const publicUid = await generateUnique10DigitUidMongo(deps);
  await users.updateOne({ id }, { $set: { publicUid, updatedAt: new Date() } });
  return publicUid;
}

export async function getAuthEnvelopePartsMongo(
  userId: number,
  deps: AuthRepoDeps = {}
): Promise<{
  user: AuthUserRecord | null;
  profile: UserProfileDoc | null;
  creatorProfile: CreatorProfileDoc | null;
  unreadNotifications: number;
}> {
  const id = assertPositiveIntId(userId, 'userId');
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const profiles = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, deps.db);
  const creatorProfiles = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);
  const notifications = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, deps.db);

  const [userDoc, profileDoc, creatorProfileDoc, unreadNotifications] = await Promise.all([
    users.findOne({ id }),
    profiles.findOne({ userId: id }),
    creatorProfiles.findOne({ userId: id }),
    notifications.countDocuments({ userId: id, isRead: false }),
  ]);

  const cleanProfile = profileDoc
    ? (({ _id: _omit, ...rest }) => rest)(profileDoc) as UserProfileDoc
    : null;
  const cleanCreatorProfile = creatorProfileDoc
    ? (({ _id: _omit, ...rest }) => rest)(creatorProfileDoc) as CreatorProfileDoc
    : null;

  return {
    user: userDoc ? mapUserDocToAuthUser(userDoc) : null,
    profile: cleanProfile,
    creatorProfile: cleanCreatorProfile,
    unreadNotifications,
  };
}

// ===== Pending Signups & OTP Flows =====

export async function isPendingSignupSupersededMongo(
  pending: { email: string; status: string; attemptVersion: number },
  deps: AuthRepoDeps = {},
  session?: ClientSession
): Promise<boolean> {
  if (pending.status === 'superseded') return true;
  const emailLower = normalizeEmail(pending.email);
  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  const newer = await col.findOne(
    { emailLower, attemptVersion: { $gt: pending.attemptVersion } },
    { ...(session ? { session } : {}), projection: { id: 1 } }
  );
  return Boolean(newer);
}

export async function invalidatePendingSignupMongo(
  params: { pendingToken?: string; clientAttemptId?: string },
  deps: AuthRepoDeps = {}
): Promise<boolean> {
  const pendingToken = params.pendingToken?.trim().slice(0, 128) || '';
  const clientAttemptId = params.clientAttemptId?.trim().slice(0, 128) || '';
  if (!pendingToken && !clientAttemptId) return false;

  const orClauses: Record<string, unknown>[] = [];
  if (pendingToken) orClauses.push({ pendingToken });
  if (clientAttemptId) orClauses.push({ clientAttemptId });

  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  const res = await col.updateMany(
    { status: 'pending', $or: orClauses },
    { $set: { status: 'superseded', updatedAt: new Date() } }
  );
  return res.modifiedCount > 0;
}

export async function initiateSignupOtpMongo(
  params: {
    pendingToken: string;
    clientAttemptId: string;
    previousPendingToken?: string;
    email: string;
    username: string | null;
    name: string;
    passwordHash: string;
    role: UserRole;
    profilePayload: Record<string, string | null>;
    otpHash: string;
    otpExpiresAt: Date;
    ipAddress: string | null;
  },
  deps: AuthRepoDeps = {}
): Promise<
  | { status: 201; createdPending: PendingSignupDoc }
  | { status: 429; error: string }
> {
  const emailLower = normalizeEmail(params.email);
  const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
  const db = deps.db ?? getMongoDb();

  return withMongoTransaction(
    async (session) => {
      await acquirePerEmailSignupLock(emailLower, session, db);
      const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, db);

      const recentCount = await col.countDocuments(
        { emailLower, createdAt: { $gt: fifteenMinsAgo } },
        { session }
      );
      if (recentCount >= OTP_RECENT_WINDOW_LIMIT) {
        return {
          status: 429 as const,
          error: 'Too many OTP requests for this email. Please wait 15 minutes and try again.',
        };
      }

      const latestPending = await col.findOne(
        { emailLower, status: 'pending' },
        { sort: { attemptVersion: -1 }, session }
      );

      const detailsChanged = Boolean(
        params.previousPendingToken ||
          (latestPending &&
            (latestPending.name !== params.name ||
              (latestPending.clientAttemptId &&
                latestPending.clientAttemptId !== params.clientAttemptId)))
      );

      if (
        latestPending &&
        !detailsChanged &&
        Date.now() - new Date(latestPending.lastSentAt).getTime() < OTP_COOLDOWN_MS
      ) {
        return {
          status: 429 as const,
          error: 'An OTP was just sent to this email. Please check your inbox or wait a moment.',
        };
      }

      const now = new Date();
      const supersedeFilter: Record<string, unknown> = {
        status: 'pending',
        ...(params.previousPendingToken
          ? { $or: [{ emailLower }, { pendingToken: params.previousPendingToken }] }
          : { emailLower }),
      };
      await col.updateMany(
        supersedeFilter,
        { $set: { status: 'superseded', updatedAt: now } },
        { session }
      );

      const maxDoc = await col.findOne(
        { emailLower },
        { sort: { attemptVersion: -1 }, projection: { attemptVersion: 1 }, session }
      );
      const attemptVersion = (maxDoc?.attemptVersion ?? 0) + 1;
      const id = await getNextSequenceId(MONGO_COLLECTIONS.pendingSignups, { db, session });

      const createdPending: PendingSignupDoc = {
        id,
        pendingToken: params.pendingToken,
        email: emailLower,
        emailLower,
        username: params.username,
        name: params.name,
        passwordHash: params.passwordHash,
        role: params.role,
        profilePayload: params.profilePayload,
        otpHash: params.otpHash,
        otpExpiresAt: params.otpExpiresAt,
        attemptsCount: 0,
        resendCount: 0,
        lastSentAt: now,
        status: 'pending',
        clientAttemptId: params.clientAttemptId,
        attemptVersion,
        verifiedAt: null,
        ipAddress: params.ipAddress,
        createdAt: now,
        updatedAt: now,
      };
      await col.insertOne(createdPending, { session });
      return { status: 201 as const, createdPending };
    },
    { client: deps.client }
  );
}

export async function deletePendingSignupByIdMongo(
  id: number,
  deps: AuthRepoDeps = {}
): Promise<void> {
  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  await col.deleteOne({ id: assertPositiveIntId(id, 'pendingSignupId') });
}

export async function checkAndMarkSupersededMidFlightMongo(
  pendingId: number,
  email: string,
  attemptVersion: number,
  deps: AuthRepoDeps = {}
): Promise<boolean> {
  const emailLower = normalizeEmail(email);
  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  const [fresh, maxDoc] = await Promise.all([
    col.findOne({ id: pendingId }, { projection: { status: 1, attemptVersion: 1 } }),
    col.findOne({ emailLower }, { sort: { attemptVersion: -1 }, projection: { attemptVersion: 1 } }),
  ]);

  const superseded =
    !fresh || fresh.status !== 'pending' || (maxDoc?.attemptVersion ?? 0) > attemptVersion;

  if (superseded && fresh?.status === 'pending') {
    await col.updateOne(
      { id: pendingId },
      { $set: { status: 'superseded', updatedAt: new Date() } }
    );
  }
  return superseded;
}

export async function findPendingSignupByTokenMongo(
  pendingToken: string,
  deps: AuthRepoDeps = {}
): Promise<PendingSignupDoc | null> {
  const clean = assertSafeString(pendingToken, 'pendingToken').trim();
  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  return col.findOne({ pendingToken: clean });
}

export async function markPendingSignupExpiredMongo(
  id: number,
  deps: AuthRepoDeps = {}
): Promise<void> {
  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  await col.updateOne(
    { id: assertPositiveIntId(id), status: 'pending' },
    { $set: { status: 'expired', updatedAt: new Date() } }
  );
}

/**
 * Atomically increments OTP failure counter and locks at 5 attempts in a single DB round-trip.
 */
export async function recordFailedOtpAttemptMongo(
  id: number,
  fallbackAttempts: number,
  deps: AuthRepoDeps = {}
): Promise<{ attemptsCount: number; status: string }> {
  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  const now = new Date();
  const updated = await col.findOneAndUpdate(
    { id: assertPositiveIntId(id), status: 'pending' },
    [
      {
        $set: {
          attemptsCount: { $add: ['$attemptsCount', 1] },
          status: {
            $cond: [
              { $gte: [{ $add: ['$attemptsCount', 1] }, OTP_MAX_ATTEMPTS_LIMIT] },
              'locked',
              'pending',
            ],
          },
          updatedAt: now,
        },
      },
    ],
    { returnDocument: 'after', projection: { attemptsCount: 1, status: 1 } }
  );

  const attemptsCount = updated?.attemptsCount ?? fallbackAttempts + 1;
  const status = updated?.status ?? (attemptsCount >= OTP_MAX_ATTEMPTS_LIMIT ? 'locked' : 'pending');
  return { attemptsCount, status };
}

export async function verifyOtpAndCreateUserMongo(
  pending: PendingSignupDoc,
  deps: AuthRepoDeps = {},
  options?: {
    onCreatorCreated?: (creatorUserId: number, session: ClientSession) => Promise<void>;
  }
): Promise<AuthUserRecord> {
  const db = deps.db ?? getMongoDb();
  const emailLower = normalizeEmail(pending.email);

  return withMongoTransaction(
    async (session) => {
      await acquirePerEmailSignupLock(emailLower, session, db);
      const pendingCol = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, db);
      const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
      const profilesCol = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
      const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);
      const notifCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);
      const now = new Date();

      const newerAttempt = await pendingCol.findOne(
        { emailLower, attemptVersion: { $gt: pending.attemptVersion } },
        { session, projection: { id: 1 } }
      );
      if (newerAttempt) {
        await pendingCol.updateOne(
          { id: pending.id },
          { $set: { status: 'superseded', updatedAt: now } },
          { session }
        );
        throw Object.assign(
          new Error('Your signup details have changed. This OTP is no longer valid — please request a new OTP.'),
          { httpStatus: 409, superseded: true }
        );
      }

      const claimed = await pendingCol.findOneAndUpdate(
        { id: pending.id, status: 'pending', otpExpiresAt: { $gt: now } },
        { $set: { status: 'verified', verifiedAt: now, updatedAt: now } },
        { returnDocument: 'after', session }
      );
      if (!claimed) {
        throw Object.assign(
          new Error('Verification session already processed, superseded, or expired.'),
          { httpStatus: 409 }
        );
      }

      const existingEmailUser = await usersCol.findOne(
        { emailLower },
        { session, projection: { id: 1 } }
      );
      if (existingEmailUser) {
        throw Object.assign(new Error('An account with this email already exists. Please sign in.'), {
          httpStatus: 409,
        });
      }

      if (claimed.username && (await isUsernameTakenMongo(claimed.username, undefined, { db }, session))) {
        throw Object.assign(
          new Error('This username was claimed by another user. Please sign up with a different username.'),
          { httpStatus: 409 }
        );
      }

      const newUserId = await getNextSequenceId(MONGO_COLLECTIONS.users, { db, session });
      const uid = `local-${crypto.randomBytes(12).toString('hex')}`;
      const publicUid = await generateUnique10DigitUidMongo({ db }, session);
      const payload = claimed.profilePayload || {};
      const cleanUsername = claimed.username ? normalizeHandle(claimed.username) : null;

      const userDoc: UserDoc = {
        id: newUserId,
        uid,
        publicUid,
        username: cleanUsername,
        usernameLower: cleanUsername,
        email: emailLower,
        emailLower,
        passwordHash: claimed.passwordHash,
        name: claimed.name,
        role: claimed.role,
        status: 'active',
        blockedReason: null,
        blockedUntil: null,
        blockedAt: null,
        blockedBy: null,
        emailVerified: true,
        avatarUrl: null,
        bio: payload.bio || null,
        sessionVersion: 1,
        createdAt: now,
        updatedAt: now,
      };
      await usersCol.insertOne(userDoc, { session });

      const profileId = await getNextSequenceId(MONGO_COLLECTIONS.userProfiles, { db, session });
      const combinedLocation = [payload.state, payload.country].filter(Boolean).join(', ');
      const profileCompleted = Boolean(
        claimed.username && (payload.state || payload.country || payload.occupationRole)
      );
      await profilesCol.insertOne(
        {
          id: profileId,
          userId: newUserId,
          headline: payload.occupationRole || null,
          institution: null,
          location: combinedLocation || null,
          state: payload.state || null,
          country: payload.country || null,
          occupationRole: payload.occupationRole || null,
          gender: payload.gender || null,
          dateOfBirth: payload.dateOfBirth || null,
          profileCompleted,
          languagePreference: 'English',
          websiteUrl: null,
          socialLinks: null,
          personalizationEnabled: true,
          updatedAt: now,
        },
        { session }
      );

      if (claimed.role === 'creator' || claimed.role === 'admin') {
        const cpId = await getNextSequenceId(MONGO_COLLECTIONS.creatorProfiles, { db, session });
        await creatorProfilesCol.insertOne(
          {
            id: cpId,
            userId: newUserId,
            displayName: claimed.name,
            tagline: null,
            expertise: null,
            payoutMethod: 'upi',
            payoutDetails: null,
            customCommissionRateBps: null,
            verified: false,
            acceptedCreatorAgreement: true,
            agreementAcceptedAt: now,
            totalSales: 0,
            followerCount: 0,
            createdAt: now,
            updatedAt: now,
          },
          { session }
        );
        // Safe STEP 4 boundary: creator_wallets initialization runs via hook once STEP 4 migrates wallets
        if (options?.onCreatorCreated) {
          await options.onCreatorCreated(newUserId, session);
        }
      }

      const notifId = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
      await notifCol.insertOne(
        {
          id: notifId,
          userId: newUserId,
          type: 'welcome',
          title: 'Welcome to ScholarPress',
          message: 'Email verified successfully. Your ScholarPress account is now active.',
          link: '#/dashboard',
          isRead: false,
          createdAt: now,
        },
        { session }
      );

      return mapUserDocToAuthUser(userDoc);
    },
    { client: deps.client }
  );
}

export async function resendOtpUpdateMongo(
  params: { id: number; otpHash: string; otpExpiresAt: Date },
  deps: AuthRepoDeps = {}
): Promise<boolean> {
  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  const now = new Date();
  const updated = await col.findOneAndUpdate(
    { id: assertPositiveIntId(params.id), status: { $in: ['pending', 'expired', 'locked'] } },
    {
      $set: {
        otpHash: params.otpHash,
        otpExpiresAt: params.otpExpiresAt,
        attemptsCount: 0,
        lastSentAt: now,
        status: 'pending',
        updatedAt: now,
      },
      $inc: { resendCount: 1 },
    },
    { returnDocument: 'after', projection: { id: 1 } }
  );
  return Boolean(updated);
}

export async function purgeExpiredPendingSignupsMongo(deps: AuthRepoDeps = {}): Promise<void> {
  const col = getMongoCollection<PendingSignupDoc>(MONGO_COLLECTIONS.pendingSignups, deps.db);
  const now = new Date();
  const abandonedCutoff = new Date(Date.now() - 60 * 60 * 1000);
  const verifiedCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

  await col.updateMany(
    { status: 'pending', otpExpiresAt: { $lt: now } },
    { $set: { status: 'expired', updatedAt: now } }
  );

  await col.deleteMany({
    $or: [
      { status: 'verified', verifiedAt: { $lt: verifiedCutoff } },
      {
        status: { $in: ['expired', 'locked', 'pending', 'superseded'] },
        $or: [
          { otpExpiresAt: { $lt: abandonedCutoff } },
          { updatedAt: { $lt: abandonedCutoff } },
        ],
      },
    ],
  });
}

// ===== Password Reset, Rotation & Email Verification Tokens =====

export async function countRecentPasswordResetRequestsMongo(
  userId: number,
  since: Date,
  deps: AuthRepoDeps = {}
): Promise<number> {
  const col = getMongoCollection<PasswordResetTokenDoc>(MONGO_COLLECTIONS.passwordResetTokens, deps.db);
  return col.countDocuments({ userId: assertPositiveIntId(userId), createdAt: { $gt: since } });
}

export async function createPasswordResetTokenMongo(
  params: { userId: number; tokenHash: string; expiresAt: Date; ipAddress: string | null },
  deps: AuthRepoDeps = {}
): Promise<{ id: number }> {
  const db = deps.db ?? getMongoDb();
  const userId = assertPositiveIntId(params.userId, 'userId');
  return withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<PasswordResetTokenDoc>(MONGO_COLLECTIONS.passwordResetTokens, db);
      const now = new Date();
      await col.updateMany(
        { userId, usedAt: null },
        { $set: { usedAt: now } },
        { session }
      );
      const id = await getNextSequenceId(MONGO_COLLECTIONS.passwordResetTokens, { db, session });
      await col.insertOne(
        {
          id,
          userId,
          tokenHash: params.tokenHash,
          expiresAt: params.expiresAt,
          usedAt: null,
          ipAddress: params.ipAddress,
          createdAt: now,
        },
        { session }
      );
      return { id };
    },
    { client: deps.client }
  );
}

export async function deletePasswordResetTokenByIdMongo(
  id: number,
  deps: AuthRepoDeps = {}
): Promise<void> {
  const col = getMongoCollection<PasswordResetTokenDoc>(MONGO_COLLECTIONS.passwordResetTokens, deps.db);
  await col.deleteOne({ id: assertPositiveIntId(id) });
}

export async function validatePasswordResetTokenMongo(
  tokenHash: string,
  deps: AuthRepoDeps = {}
): Promise<{
  id: number;
  userId: number;
  expiresAt: Date;
  usedAt: Date | null;
  userEmail: string;
  userStatus: string;
} | null> {
  const cleanHash = assertSafeString(tokenHash, 'tokenHash');
  const col = getMongoCollection<PasswordResetTokenDoc>(MONGO_COLLECTIONS.passwordResetTokens, deps.db);
  const tokenDoc = await col.findOne({ tokenHash: cleanHash });
  if (!tokenDoc) return null;

  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const userDoc = await users.findOne(
    { id: tokenDoc.userId },
    { projection: { email: 1, status: 1 } }
  );
  if (!userDoc) return null;

  return {
    id: tokenDoc.id,
    userId: tokenDoc.userId,
    expiresAt: tokenDoc.expiresAt,
    usedAt: tokenDoc.usedAt ?? null,
    userEmail: userDoc.email,
    userStatus: userDoc.status,
  };
}

export async function consumePasswordResetTokenMongo(
  tokenHash: string,
  newPasswordHash: string,
  deps: AuthRepoDeps = {}
): Promise<{ id: number; email: string }> {
  const db = deps.db ?? getMongoDb();
  const cleanHash = assertSafeString(tokenHash, 'tokenHash');

  return withMongoTransaction(
    async (session) => {
      const now = new Date();
      const resetCol = getMongoCollection<PasswordResetTokenDoc>(MONGO_COLLECTIONS.passwordResetTokens, db);
      const authTokCol = getMongoCollection<AuthTokenDoc>(MONGO_COLLECTIONS.authTokens, db);
      const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
      const notifCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);

      const existing = await resetCol.findOne({ tokenHash: cleanHash }, { session });
      if (!existing) {
        throw Object.assign(new Error('This password reset link is invalid.'), {
          httpStatus: 400,
          reason: 'invalid',
        });
      }
      if (existing.usedAt) {
        throw Object.assign(
          new Error('This password reset link has already been used. Please request a new reset link.'),
          { httpStatus: 400, reason: 'used' }
        );
      }
      if (new Date(existing.expiresAt).getTime() <= now.getTime()) {
        throw Object.assign(
          new Error('This password reset link has expired. Please request a new reset link.'),
          { httpStatus: 400, reason: 'expired' }
        );
      }

      const claimed = await resetCol.findOneAndUpdate(
        { id: existing.id, usedAt: null, expiresAt: { $gt: now } },
        { $set: { usedAt: now } },
        { returnDocument: 'after', session }
      );
      if (!claimed) {
        throw Object.assign(
          new Error('This password reset link has already been used or expired.'),
          { httpStatus: 400, reason: 'used' }
        );
      }

      await resetCol.updateMany(
        { userId: claimed.userId, usedAt: null },
        { $set: { usedAt: now } },
        { session }
      );
      await authTokCol.updateMany(
        { userId: claimed.userId, type: 'password_reset', usedAt: null },
        { $set: { usedAt: now } },
        { session }
      );

      const updatedUser = await usersCol.findOneAndUpdate(
        { id: claimed.userId, status: 'active' },
        {
          $set: { passwordHash: newPasswordHash, emailVerified: true, updatedAt: now },
          $inc: { sessionVersion: 1 },
        },
        { returnDocument: 'after', projection: { id: 1, email: 1 }, session }
      );
      if (!updatedUser) {
        throw Object.assign(
          new Error('Account not found or restricted. Cannot reset password.'),
          { httpStatus: 400, reason: 'invalid' }
        );
      }

      const notifId = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
      await notifCol.insertOne(
        {
          id: notifId,
          userId: updatedUser.id,
          type: 'security',
          title: 'Password reset completed',
          message: 'Your ScholarPress account password was successfully reset.',
          link: '#/dashboard/settings',
          isRead: false,
          createdAt: now,
        },
        { session }
      );

      return { id: updatedUser.id, email: updatedUser.email };
    },
    { client: deps.client }
  );
}

export async function purgeExpiredPasswordResetTokensMongo(deps: AuthRepoDeps = {}): Promise<void> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const col = getMongoCollection<PasswordResetTokenDoc>(MONGO_COLLECTIONS.passwordResetTokens, deps.db);
  await col.deleteMany({
    $or: [{ expiresAt: { $lt: cutoff } }, { usedAt: { $lt: cutoff } }],
  });
}

export async function rotateUserPasswordMongo(
  userId: number,
  newPasswordHash: string,
  deps: AuthRepoDeps = {}
): Promise<void> {
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  await users.updateOne(
    { id: assertPositiveIntId(userId, 'userId') },
    { $set: { passwordHash: newPasswordHash, updatedAt: new Date() } }
  );
}

export async function createEmailVerificationTokenMongo(
  params: { userId: number; token: string; expiresAt: Date },
  deps: AuthRepoDeps = {}
): Promise<void> {
  const col = getMongoCollection<AuthTokenDoc>(MONGO_COLLECTIONS.authTokens, deps.db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.authTokens, { db: deps.db });
  await col.insertOne({
    id,
    userId: assertPositiveIntId(params.userId, 'userId'),
    token: params.token,
    type: 'email_verify',
    expiresAt: params.expiresAt,
    usedAt: null,
    createdAt: new Date(),
  });
}

export async function consumeEmailVerificationTokenMongo(
  token: string,
  deps: AuthRepoDeps = {}
): Promise<{ userId: number } | null> {
  const db = deps.db ?? getMongoDb();
  const cleanToken = assertSafeString(token, 'token').trim();
  const now = new Date();

  return withMongoTransaction(
    async (session) => {
      const tokCol = getMongoCollection<AuthTokenDoc>(MONGO_COLLECTIONS.authTokens, db);
      const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
      const claimed = await tokCol.findOneAndUpdate(
        { token: cleanToken, type: 'email_verify', usedAt: null, expiresAt: { $gt: now } },
        { $set: { usedAt: now } },
        { returnDocument: 'after', session }
      );
      if (!claimed) return null;
      await usersCol.updateOne(
        { id: claimed.userId },
        { $set: { emailVerified: true, updatedAt: now } },
        { session }
      );
      return { userId: claimed.userId };
    },
    { client: deps.client }
  );
}

/**
 * Atomically promotes the authorized Primary Super Admin account to `admin`,
 * ensures its verified `creator_profiles` and `creator_wallets` documents exist,
 * and writes an `admin_bootstrap` audit log entry.
 *
 * Caller MUST enforce `isSuperAdminEmail(req.user.email)` before invoking this helper.
 */
export async function bootstrapAdminAccountMongo(
  params: {
    userId: number;
    name: string;
    email: string;
    ipAddress?: string | null;
    now?: Date;
  },
  deps: AuthRepoDeps = {}
): Promise<{
  userId: number;
  role: UserRole;
  creatorProfileCreated: boolean;
  walletCreated: boolean;
  auditLogId: number;
}> {
  const safeId = assertPositiveIntId(params.userId, 'userId');
  const safeName = assertSafeString(params.name, 'name').trim() || 'Administrator';
  const safeEmail = assertSafeString(params.email, 'email').trim().toLowerCase();
  const ipAddress = params.ipAddress ? String(params.ipAddress).slice(0, 128) : null;
  const now = params.now ?? new Date();
  const db = deps.db ?? getMongoDb();

  return withMongoTransaction(
    async (session) => {
      const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
      const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(
        MONGO_COLLECTIONS.creatorProfiles,
        db
      );
      const walletsCol = getMongoCollection<CreatorWalletDoc>(
        MONGO_COLLECTIONS.creatorWallets,
        db
      );
      const auditCol = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);

      const user = await usersCol.findOne({ id: safeId }, { session });
      if (!user) {
        const err = new Error('User not found.') as Error & { httpStatus?: number };
        err.httpStatus = 404;
        throw err;
      }

      await usersCol.updateOne(
        { id: safeId },
        { $set: { role: 'admin', status: 'active', updatedAt: now } },
        { session }
      );

      let creatorProfileCreated = false;
      const existingProfile = await creatorProfilesCol.findOne({ userId: safeId }, { session });
      if (!existingProfile) {
        const cpId = await getNextSequenceId(MONGO_COLLECTIONS.creatorProfiles, { db, session });
        await creatorProfilesCol.insertOne(
          {
            id: cpId,
            userId: safeId,
            displayName: safeName,
            tagline: null,
            expertise: null,
            payoutMethod: 'upi',
            payoutDetails: null,
            customCommissionRateBps: null,
            verified: true,
            acceptedCreatorAgreement: true,
            agreementAcceptedAt: now,
            totalSales: 0,
            followerCount: 0,
            createdAt: now,
            updatedAt: now,
          },
          { session }
        );
        creatorProfileCreated = true;
      }

      let walletCreated = false;
      const existingWallet = await walletsCol.findOne({ creatorId: safeId }, { session });
      if (!existingWallet) {
        const wId = await getNextSequenceId(MONGO_COLLECTIONS.creatorWallets, { db, session });
        await walletsCol.insertOne(
          {
            id: wId,
            creatorId: safeId,
            totalEarningsPaise: 0,
            pendingEarningsPaise: 0,
            availableBalancePaise: 0,
            withdrawnAmountPaise: 0,
            updatedAt: now,
          },
          { session }
        );
        walletCreated = true;
      }

      const auditLogId = await getNextSequenceId(MONGO_COLLECTIONS.auditLogs, { db, session });
      await auditCol.insertOne(
        {
          id: auditLogId,
          actorId: safeId,
          action: 'admin_bootstrap',
          entityType: 'user',
          entityId: String(safeId),
          details: { email: safeEmail },
          ipAddress,
          createdAt: now,
        },
        { session }
      );

      return {
        userId: safeId,
        role: 'admin' as UserRole,
        creatorProfileCreated,
        walletCreated,
        auditLogId,
      };
    },
    { client: deps.client }
  );
}

export function isMongoAuthUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof MongoConfigError) {
    return (
      err.category === 'NOT_CONFIGURED' ||
      err.category === 'NOT_CONNECTED' ||
      err.category === 'NETWORK_UNREACHABLE' ||
      err.category === 'DNS_RESOLUTION_FAILED' ||
      err.category === 'TIMEOUT' ||
      err.category === 'TLS_ERROR' ||
      err.category === 'TOPOLOGY_CLOSED'
    );
  }
  const e = err as { code?: unknown; message?: unknown; cause?: unknown };
  const msg = String(e.message || '').toLowerCase();
  const code = String(e.code || '').toUpperCase();
  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    msg.includes('server selection timed out') ||
    msg.includes('topology is closed') ||
    msg.includes('not initialized')
  ) {
    return true;
  }
  if (e.cause && e.cause !== err) {
    return isMongoAuthUnavailableError(e.cause);
  }
  return false;
}
