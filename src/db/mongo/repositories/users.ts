import type { ClientSession, Db } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { getNextSequenceId } from '../counters.ts';
import { withMongoTransaction } from '../transactions.ts';
import { assertPositiveIntId, assertSafeString } from '../validators.ts';
import type {
  ContentFileDoc,
  CreatorProfileDoc,
  NotificationDoc,
  PayoutDetails,
  UserDoc,
  UserProfileDoc,
  UserRole,
} from '../types.ts';
import {
  isUsernameTakenMongo,
  mapUserDocToAuthUser,
  type AuthRepoDeps,
  type AuthUserRecord,
} from './auth.ts';

/**
 * MongoDB Users, Profiles, Creator Profiles & Avatar Metadata Repository
 * (STEP 3 — Sub-Phase B)
 *
 * Cross-Module Boundaries:
 * - STEP 4 (Financials): `creator_wallets`, `purchases`, `earnings`, `payouts`,
 *   `withdrawals`, and `transactions` are NOT read or written here.
 *   `activateCreatorProfileMongo` exposes an optional `onCreatorActivated` hook
 *   for future STEP 4 wallet initialization.
 * - Storage: Avatar image binaries remain strictly in S3/Tigris object storage;
 *   only metadata/references (`users.avatarUrl`) are managed here.
 */

export type PublicUserProfileRecord = Omit<UserProfileDoc, '_id'>;
export type PublicCreatorProfileRecord = Omit<CreatorProfileDoc, '_id'>;

function isDuplicateKeyError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 11000);
}

function normalizeHandle(raw: string): string {
  return assertSafeString(raw, 'username').trim().replace(/^@+/, '').toLowerCase();
}

export function mapUserProfileDoc(doc: UserProfileDoc): PublicUserProfileRecord {
  return {
    id: doc.id,
    userId: doc.userId,
    headline: doc.headline ?? null,
    institution: doc.institution ?? null,
    location: doc.location ?? null,
    state: doc.state ?? null,
    country: doc.country ?? null,
    occupationRole: doc.occupationRole ?? null,
    gender: doc.gender ?? null,
    dateOfBirth: doc.dateOfBirth ?? null,
    profileCompleted: Boolean(doc.profileCompleted),
    languagePreference: doc.languagePreference || 'English',
    websiteUrl: doc.websiteUrl ?? null,
    socialLinks: doc.socialLinks ?? null,
    personalizationEnabled: doc.personalizationEnabled !== false,
    updatedAt: doc.updatedAt,
  };
}

export function mapCreatorProfileDoc(doc: CreatorProfileDoc): PublicCreatorProfileRecord {
  return {
    id: doc.id,
    userId: doc.userId,
    displayName: doc.displayName,
    tagline: doc.tagline ?? null,
    expertise: doc.expertise ?? null,
    payoutMethod: doc.payoutMethod || 'upi',
    payoutDetails: doc.payoutDetails ?? null,
    customCommissionRateBps: doc.customCommissionRateBps ?? null,
    verified: Boolean(doc.verified),
    acceptedCreatorAgreement: Boolean(doc.acceptedCreatorAgreement),
    agreementAcceptedAt: doc.agreementAcceptedAt ?? null,
    totalSales: Number(doc.totalSales ?? 0),
    followerCount: Number(doc.followerCount ?? 0),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function sanitizePayoutDetails(raw: unknown, method: 'upi' | 'bank_transfer'): PayoutDetails {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const src = raw as Record<string, unknown>;
  if (method === 'upi') {
    return typeof src.upiId === 'string' ? { upiId: src.upiId.trim().slice(0, 120) } : {};
  }
  const out: PayoutDetails = {};
  if (typeof src.accountHolder === 'string') out.accountHolder = src.accountHolder.trim().slice(0, 120);
  if (typeof src.accountNumber === 'string') out.accountNumber = src.accountNumber.trim().slice(0, 40);
  if (typeof src.ifscCode === 'string') out.ifscCode = src.ifscCode.trim().toUpperCase().slice(0, 20);
  if (typeof src.bankName === 'string') out.bankName = src.bankName.trim().slice(0, 120);
  return out;
}

// ===== Read Helpers =====

export async function getUserProfileByUserIdMongo(
  userId: number,
  deps: AuthRepoDeps = {},
  session?: ClientSession
): Promise<PublicUserProfileRecord | null> {
  const id = assertPositiveIntId(userId, 'userId');
  const col = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, deps.db);
  const doc = await col.findOne({ userId: id }, session ? { session } : undefined);
  return doc ? mapUserProfileDoc(doc) : null;
}

export async function getCreatorProfileByUserIdMongo(
  userId: number,
  deps: AuthRepoDeps = {},
  session?: ClientSession
): Promise<PublicCreatorProfileRecord | null> {
  const id = assertPositiveIntId(userId, 'userId');
  const col = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);
  const doc = await col.findOne({ userId: id }, session ? { session } : undefined);
  return doc ? mapCreatorProfileDoc(doc) : null;
}

export async function getUserWithProfilesMongo(
  userId: number,
  deps: AuthRepoDeps = {}
): Promise<{
  user: AuthUserRecord | null;
  profile: PublicUserProfileRecord | null;
  creatorProfile: PublicCreatorProfileRecord | null;
}> {
  const id = assertPositiveIntId(userId, 'userId');
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const profiles = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, deps.db);
  const creatorProfiles = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);

  const [userDoc, profileDoc, creatorProfileDoc] = await Promise.all([
    users.findOne({ id }),
    profiles.findOne({ userId: id }),
    creatorProfiles.findOne({ userId: id }),
  ]);

  return {
    user: userDoc ? mapUserDocToAuthUser(userDoc) : null,
    profile: profileDoc ? mapUserProfileDoc(profileDoc) : null,
    creatorProfile: creatorProfileDoc ? mapCreatorProfileDoc(creatorProfileDoc) : null,
  };
}

// ===== User Profile Upsert & Update =====

export interface UserProfilePatch {
  headline?: string | null;
  institution?: string | null;
  location?: string | null;
  state?: string | null;
  country?: string | null;
  occupationRole?: string | null;
  gender?: string | null;
  dateOfBirth?: string | null;
  profileCompleted?: boolean;
  languagePreference?: string;
  websiteUrl?: string | null;
  socialLinks?: Record<string, string> | null;
  personalizationEnabled?: boolean;
}

/**
 * Concurrency-safe 1:1 user_profiles upsert (allocates sequence id on insert only
 * and safely recovers from concurrent duplicate-key E11000 races).
 */
export async function upsertUserProfileMongo(
  userId: number,
  patch: UserProfilePatch,
  deps: AuthRepoDeps = {},
  session?: ClientSession
): Promise<PublicUserProfileRecord> {
  const id = assertPositiveIntId(userId, 'userId');
  const db = deps.db;
  const col = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
  const opt = session ? { session } : {};
  const now = new Date();

  const existing = await col.findOne({ userId: id }, opt);
  if (existing) {
    const $set: Record<string, unknown> = { updatedAt: now };
    if (patch.headline !== undefined) $set.headline = patch.headline;
    if (patch.institution !== undefined) $set.institution = patch.institution;
    if (patch.location !== undefined) $set.location = patch.location;
    if (patch.state !== undefined) $set.state = patch.state;
    if (patch.country !== undefined) $set.country = patch.country;
    if (patch.occupationRole !== undefined) $set.occupationRole = patch.occupationRole;
    if (patch.gender !== undefined) $set.gender = patch.gender;
    if (patch.dateOfBirth !== undefined) $set.dateOfBirth = patch.dateOfBirth;
    if (patch.profileCompleted !== undefined) $set.profileCompleted = patch.profileCompleted;
    if (patch.languagePreference !== undefined) $set.languagePreference = patch.languagePreference;
    if (patch.websiteUrl !== undefined) $set.websiteUrl = patch.websiteUrl;
    if (patch.socialLinks !== undefined) $set.socialLinks = patch.socialLinks;
    if (patch.personalizationEnabled !== undefined) $set.personalizationEnabled = patch.personalizationEnabled;

    const updated = await col.findOneAndUpdate(
      { userId: id },
      { $set },
      { returnDocument: 'after', ...opt }
    );
    return mapUserProfileDoc(updated ?? { ...existing, ...$set } as UserProfileDoc);
  }

  const newProfileId = await getNextSequenceId(MONGO_COLLECTIONS.userProfiles, { db, session });
  const doc: UserProfileDoc = {
    id: newProfileId,
    userId: id,
    headline: patch.headline ?? null,
    institution: patch.institution ?? null,
    location: patch.location ?? null,
    state: patch.state ?? null,
    country: patch.country ?? null,
    occupationRole: patch.occupationRole ?? null,
    gender: patch.gender ?? null,
    dateOfBirth: patch.dateOfBirth ?? null,
    profileCompleted: Boolean(patch.profileCompleted),
    languagePreference: patch.languagePreference || 'English',
    websiteUrl: patch.websiteUrl ?? null,
    socialLinks: patch.socialLinks ?? null,
    personalizationEnabled: patch.personalizationEnabled !== undefined ? patch.personalizationEnabled : true,
    updatedAt: now,
  };

  try {
    await col.insertOne(doc, opt);
    return mapUserProfileDoc(doc);
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const $set: Record<string, unknown> = { ...patch, updatedAt: now };
      const retried = await col.findOneAndUpdate(
        { userId: id },
        { $set },
        { returnDocument: 'after', ...opt }
      );
      if (retried) return mapUserProfileDoc(retried);
    }
    throw err;
  }
}

export interface UpdateUserAndProfilesParams {
  userId: number;
  name: string;
  bio: string;
  username?: string;
  profile: UserProfilePatch;
  creatorProfile?: {
    displayName: string;
    tagline: string;
    expertise: string;
  } | null;
}

/**
 * Atomic transaction for PUT /api/auth/profile:
 * - Updates `users` (name, bio, optional unique case-insensitive username)
 * - Upserts `user_profiles`
 * - Updates `creator_profiles` when provided and the user is a creator or admin
 */
export async function updateUserAndProfilesMongo(
  params: UpdateUserAndProfilesParams,
  deps: AuthRepoDeps = {}
): Promise<{
  user: AuthUserRecord;
  profile: PublicUserProfileRecord;
  creatorProfile: PublicCreatorProfileRecord | null;
}> {
  const userId = assertPositiveIntId(params.userId, 'userId');
  const cleanName = assertSafeString(params.name, 'name').trim();
  const cleanBio = assertSafeString(params.bio, 'bio').trim().slice(0, 800);
  if (cleanName.length < 2) {
    throw Object.assign(new Error('Name must be at least 2 characters.'), { httpStatus: 400 });
  }

  const db = deps.db ?? getMongoDb();

  return withMongoTransaction(
    async (session) => {
      const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
      const creatorCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);
      const existingUser = await usersCol.findOne({ id: userId }, { session });
      if (!existingUser) {
        throw Object.assign(new Error('User account not found.'), { httpStatus: 404 });
      }

      const now = new Date();
      const userPatch: Record<string, unknown> = {
        name: cleanName,
        bio: cleanBio,
        updatedAt: now,
      };

      if (params.username !== undefined) {
        const normalized = normalizeHandle(params.username);
        if (normalized) {
          const taken = await isUsernameTakenMongo(normalized, userId, { db }, session);
          if (taken) {
            throw Object.assign(
              new Error('This Unique ID is already taken by another user. Each Unique ID can belong to only one user.'),
              { httpStatus: 409 }
            );
          }
          userPatch.username = normalized;
          userPatch.usernameLower = normalized;
        }
      }

      let updatedUserDoc: UserDoc | null;
      try {
        updatedUserDoc = await usersCol.findOneAndUpdate(
          { id: userId },
          { $set: userPatch },
          { returnDocument: 'after', session }
        );
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          throw Object.assign(
            new Error('This Unique ID is already taken by another user. Each Unique ID can belong to only one user.'),
            { httpStatus: 409 }
          );
        }
        throw err;
      }

      const finalUser = updatedUserDoc
        ? mapUserDocToAuthUser(updatedUserDoc)
        : mapUserDocToAuthUser({ ...existingUser, ...userPatch } as UserDoc);

      const profile = await upsertUserProfileMongo(
        userId,
        {
          ...params.profile,
          profileCompleted: true,
        },
        { db },
        session
      );

      let creatorProfile: PublicCreatorProfileRecord | null = null;
      if (params.creatorProfile && (finalUser.role === 'creator' || finalUser.role === 'admin')) {
        const cpDisplayName = assertSafeString(params.creatorProfile.displayName || cleanName, 'displayName').trim();
        const cpTagline = assertSafeString(params.creatorProfile.tagline || '', 'tagline').trim().slice(0, 180);
        const cpExpertise = assertSafeString(params.creatorProfile.expertise || '', 'expertise').trim().slice(0, 220);

        const updatedCreator = await creatorCol.findOneAndUpdate(
          { userId },
          {
            $set: {
              displayName: cpDisplayName,
              tagline: cpTagline,
              expertise: cpExpertise,
              updatedAt: now,
            },
          },
          { returnDocument: 'after', session }
        );
        creatorProfile = updatedCreator ? mapCreatorProfileDoc(updatedCreator) : null;
      } else {
        const existingCreator = await creatorCol.findOne({ userId }, { session });
        creatorProfile = existingCreator ? mapCreatorProfileDoc(existingCreator) : null;
      }

      return { user: finalUser, profile, creatorProfile };
    },
    { client: deps.client }
  );
}

// ===== Creator Profile Creation, Synchronization & Updates =====

export interface EnsureCreatorProfileParams {
  userId: number;
  displayName: string;
  tagline?: string | null;
  expertise?: string | null;
  payoutMethod?: 'upi' | 'bank_transfer';
  payoutDetails?: PayoutDetails | null;
  acceptedCreatorAgreement?: boolean;
  verified?: boolean;
}

/**
 * Concurrency-safe 1:1 creator_profiles creation/upsert.
 * Prevents duplicate creator profiles per `userId` and preserves counters (`totalSales`,
 * `followerCount`, `verified`, `customCommissionRateBps`, `createdAt`) on existing records.
 */
export async function ensureCreatorProfileMongo(
  params: EnsureCreatorProfileParams,
  deps: AuthRepoDeps = {},
  session?: ClientSession
): Promise<{ creatorProfile: PublicCreatorProfileRecord; created: boolean }> {
  const userId = assertPositiveIntId(params.userId, 'userId');
  const displayName = assertSafeString(params.displayName, 'displayName').trim();
  if (displayName.length < 2) {
    throw Object.assign(new Error('Please provide a valid creator display name.'), { httpStatus: 400 });
  }

  const db = deps.db;
  const col = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);
  const opt = session ? { session } : {};
  const now = new Date();
  const payoutMethod = params.payoutMethod === 'bank_transfer' ? 'bank_transfer' : 'upi';
  const payoutDetails = sanitizePayoutDetails(params.payoutDetails, payoutMethod);

  const existing = await col.findOne({ userId }, opt);
  if (existing) {
    const $set: Record<string, unknown> = {
      displayName,
      tagline: params.tagline !== undefined ? params.tagline : existing.tagline,
      expertise: params.expertise !== undefined ? params.expertise : existing.expertise,
      payoutMethod,
      payoutDetails,
      updatedAt: now,
    };
    if (params.acceptedCreatorAgreement) {
      $set.acceptedCreatorAgreement = true;
      $set.agreementAcceptedAt = now;
    }
    const updated = await col.findOneAndUpdate(
      { userId },
      { $set },
      { returnDocument: 'after', ...opt }
    );
    return {
      creatorProfile: mapCreatorProfileDoc(updated ?? ({ ...existing, ...$set } as CreatorProfileDoc)),
      created: false,
    };
  }

  const id = await getNextSequenceId(MONGO_COLLECTIONS.creatorProfiles, { db, session });
  const doc: CreatorProfileDoc = {
    id,
    userId,
    displayName,
    tagline: params.tagline ?? null,
    expertise: params.expertise ?? null,
    payoutMethod,
    payoutDetails,
    customCommissionRateBps: null,
    verified: Boolean(params.verified),
    acceptedCreatorAgreement: Boolean(params.acceptedCreatorAgreement),
    agreementAcceptedAt: params.acceptedCreatorAgreement ? now : null,
    totalSales: 0,
    followerCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await col.insertOne(doc, opt);
    return { creatorProfile: mapCreatorProfileDoc(doc), created: true };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const $set: Record<string, unknown> = {
        displayName,
        tagline: params.tagline ?? null,
        expertise: params.expertise ?? null,
        payoutMethod,
        payoutDetails,
        ...(params.acceptedCreatorAgreement
          ? { acceptedCreatorAgreement: true, agreementAcceptedAt: now }
          : {}),
        updatedAt: now,
      };
      const retried = await col.findOneAndUpdate(
        { userId },
        { $set },
        { returnDocument: 'after', ...opt }
      );
      if (retried) return { creatorProfile: mapCreatorProfileDoc(retried), created: false };
    }
    throw err;
  }
}

/**
 * Owner-scoped update of an existing creator profile (displayName, tagline, expertise).
 */
export async function updateCreatorProfileDetailsMongo(
  params: {
    userId: number;
    displayName: string;
    tagline?: string | null;
    expertise?: string | null;
  },
  deps: AuthRepoDeps = {}
): Promise<PublicCreatorProfileRecord | null> {
  const userId = assertPositiveIntId(params.userId, 'userId');
  const displayName = assertSafeString(params.displayName, 'displayName').trim();
  if (displayName.length < 2) {
    throw Object.assign(new Error('Please provide a valid creator display name.'), { httpStatus: 400 });
  }
  const col = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);
  const updated = await col.findOneAndUpdate(
    { userId },
    {
      $set: {
        displayName,
        tagline: params.tagline !== undefined ? String(params.tagline || '').trim().slice(0, 180) : null,
        expertise: params.expertise !== undefined ? String(params.expertise || '').trim().slice(0, 220) : null,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  return updated ? mapCreatorProfileDoc(updated) : null;
}

/**
 * Owner-scoped update of an existing creator profile's payout method & details.
 * Never creates a profile for a non-creator and never exposes another user's payout details.
 */
export async function updateCreatorPayoutDetailsMongo(
  params: {
    userId: number;
    payoutMethod: 'upi' | 'bank_transfer';
    payoutDetails: unknown;
  },
  deps: AuthRepoDeps = {}
): Promise<{
  payoutMethod: 'upi' | 'bank_transfer';
  payoutDetails: PayoutDetails;
  creatorProfile: PublicCreatorProfileRecord;
} | null> {
  const userId = assertPositiveIntId(params.userId, 'userId');
  const payoutMethod: 'upi' | 'bank_transfer' =
    params.payoutMethod === 'bank_transfer' ? 'bank_transfer' : 'upi';
  const sanitized = sanitizePayoutDetails(params.payoutDetails, payoutMethod);

  if (payoutMethod === 'upi' && (!sanitized.upiId || !sanitized.upiId.includes('@'))) {
    throw Object.assign(new Error('Please provide a valid UPI ID (e.g., name@upi).'), {
      httpStatus: 400,
    });
  }
  if (
    payoutMethod === 'bank_transfer' &&
    (!sanitized.accountHolder ||
      !sanitized.accountNumber ||
      sanitized.accountNumber.length < 8 ||
      !sanitized.ifscCode ||
      sanitized.ifscCode.length < 8)
  ) {
    throw Object.assign(
      new Error('Please provide valid bank account holder, number, and IFSC code.'),
      { httpStatus: 400 }
    );
  }

  const col = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);
  const updated = await col.findOneAndUpdate(
    { userId },
    {
      $set: {
        payoutMethod,
        payoutDetails: sanitized,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  if (!updated) return null;
  return {
    payoutMethod,
    payoutDetails: sanitized,
    creatorProfile: mapCreatorProfileDoc(updated),
  };
}

/**
 * Atomic transaction for POST /api/auth/become-creator:
 * - Verifies agreement acceptance & user existence
 * - Promotes `users.role` ('admin' is NEVER downgraded)
 * - Upserts `creator_profiles` without duplicates
 * - Inserts `creator_activated` notification
 * - Safe STEP 4 boundary: does NOT write `creator_wallets` directly; exposes optional hook
 */
export async function activateCreatorProfileMongo(
  params: {
    userId: number;
    displayName: string;
    tagline: string;
    expertise: string;
    payoutMethod: 'upi' | 'bank_transfer';
    payoutDetails: unknown;
    acceptedAgreement: boolean;
  },
  deps: AuthRepoDeps = {},
  options?: {
    onCreatorActivated?: (creatorUserId: number, session: ClientSession) => Promise<void>;
  }
): Promise<{
  user: AuthUserRecord;
  creatorProfile: PublicCreatorProfileRecord;
  created: boolean;
}> {
  if (!params.acceptedAgreement) {
    throw Object.assign(
      new Error('You must accept the Creator Agreement and Content Guidelines.'),
      { httpStatus: 400 }
    );
  }
  const userId = assertPositiveIntId(params.userId, 'userId');
  const displayName = assertSafeString(params.displayName, 'displayName').trim();
  if (displayName.length < 2) {
    throw Object.assign(new Error('Please provide a valid creator display name.'), { httpStatus: 400 });
  }

  const db = deps.db ?? getMongoDb();

  return withMongoTransaction(
    async (session) => {
      const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
      const notifCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);

      const existingUser = await usersCol.findOne({ id: userId }, { session });
      if (!existingUser) {
        throw Object.assign(new Error('User account not found.'), { httpStatus: 404 });
      }

      const nextRole: UserRole = existingUser.role === 'admin' ? 'admin' : 'creator';
      const now = new Date();
      const updatedUserDoc = await usersCol.findOneAndUpdate(
        { id: userId },
        { $set: { role: nextRole, updatedAt: now } },
        { returnDocument: 'after', session }
      );

      const { creatorProfile, created } = await ensureCreatorProfileMongo(
        {
          userId,
          displayName,
          tagline: params.tagline.trim(),
          expertise: params.expertise.trim(),
          payoutMethod: params.payoutMethod,
          payoutDetails: sanitizePayoutDetails(params.payoutDetails, params.payoutMethod),
          acceptedCreatorAgreement: true,
        },
        { db },
        session
      );

      // Safe STEP 4 boundary: creator_wallets initialization runs via hook once STEP 4 migrates wallets.
      if (options?.onCreatorActivated) {
        await options.onCreatorActivated(userId, session);
      }

      const notifId = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
      await notifCol.insertOne(
        {
          id: notifId,
          userId,
          type: 'creator_activated',
          title: 'Creator publishing enabled',
          message: 'You can now upload notes, PDFs, articles, poems, stories, and video lectures.',
          link: '#/creator',
          isRead: false,
          createdAt: now,
        },
        { session }
      );

      return {
        user: mapUserDocToAuthUser(updatedUserDoc ?? ({ ...existingUser, role: nextRole, updatedAt: now } as UserDoc)),
        creatorProfile,
        created,
      };
    },
    { client: deps.client }
  );
}

// ===== Avatar Metadata & Reference Helpers (S3/Tigris Storage Remains External) =====

export async function getUserAvatarMetaMongo(
  userId: number,
  deps: AuthRepoDeps = {}
): Promise<{ id: number; status: string; avatarUrl: string | null } | null> {
  const id = assertPositiveIntId(userId, 'userId');
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const doc = await users.findOne(
    { id },
    { projection: { id: 1, status: 1, avatarUrl: 1 } }
  );
  if (!doc) return null;
  return {
    id: doc.id,
    status: doc.status,
    avatarUrl: doc.avatarUrl ?? null,
  };
}

export async function updateUserAvatarReferenceMongo(
  userId: number,
  nextAvatarUrl: string | null,
  deps: AuthRepoDeps = {}
): Promise<{ previousAvatarUrl: string | null; avatarUrl: string | null } | null> {
  const id = assertPositiveIntId(userId, 'userId');
  const cleanNext = nextAvatarUrl === null ? null : assertSafeString(nextAvatarUrl, 'avatarUrl');
  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);

  const before = await users.findOneAndUpdate(
    { id },
    { $set: { avatarUrl: cleanNext, updatedAt: new Date() } },
    { returnDocument: 'before', projection: { id: 1, avatarUrl: 1 } }
  );
  if (!before) return null;
  return {
    previousAvatarUrl: before.avatarUrl ?? null,
    avatarUrl: cleanNext,
  };
}

/**
 * Checks whether an S3/Tigris avatar object key is still referenced by another user
 * or by a content file document in MongoDB. Zero dual-writes to PostgreSQL.
 */
export async function isAvatarObjectReferencedElsewhereMongo(
  ownerUserId: number,
  rawAvatarValue: string,
  objectKey: string,
  deps: AuthRepoDeps = {}
): Promise<boolean> {
  const ownerId = assertPositiveIntId(ownerUserId, 'ownerUserId');
  const cleanAvatar = assertSafeString(rawAvatarValue, 'avatarUrl');
  const cleanKey = assertSafeString(objectKey, 'objectKey');

  const users = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const contentFiles = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);

  const [otherUserRefs, contentFileRefs] = await Promise.all([
    users.countDocuments({ avatarUrl: cleanAvatar, id: { $ne: ownerId } }),
    contentFiles.countDocuments({ storageKey: cleanKey }),
  ]);

  return otherUserRefs > 0 || contentFileRefs > 0;
}
