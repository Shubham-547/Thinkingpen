import type { Db } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { getNextSequenceId } from '../counters.ts';
import type {
  CategoryDoc,
  ContentDoc,
  ContentEmbeddingDoc,
  ContentTagDoc,
  RecommendationEventDoc,
  SubjectDoc,
  UserDoc,
  VideoWatchProgressDoc,
} from '../types.ts';
import { isMongoAuthUnavailableError } from './auth.ts';

/**
 * MongoDB Discovery, Watch Progress & Embeddings Repository (STEP 4 — Sub-Phase 4D)
 *
 * Reuses existing MongoDB collections:
 * - `content_embeddings`
 * - `video_watch_progress`
 * - `recommendation_events`
 * - `contents`, `content_tags`, `users`, `categories`, `subjects`
 *
 * Preserves embedding model configuration, stale-job fencing, private per-user watch progress,
 * atomic monotonic max updates for concurrent playback heartbeats, and retryable 503 classification.
 */

export interface DiscoveryRepoDeps {
  db?: Db;
}

export class DiscoveryUnavailableError extends Error {
  readonly httpStatus = 503;
  readonly code = 'DB_BACKEND_UNAVAILABLE';
  readonly retryable = true;
  constructor(message = 'Discovery database backend is temporarily unavailable.') {
    super(message);
    this.name = 'DiscoveryUnavailableError';
  }
}

export function isMongoDiscoveryUnavailableError(err: unknown): boolean {
  if (err instanceof DiscoveryUnavailableError) return true;
  return isMongoAuthUnavailableError(err);
}

function getDb(deps: DiscoveryRepoDeps): Db {
  return deps.db ?? getMongoDb();
}

function assertValidVector(vector: number[], label: string): void {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error(`${label} must be a non-empty numeric array.`);
  }
  for (let i = 0; i < vector.length; i += 1) {
    if (typeof vector[i] !== 'number' || !Number.isFinite(vector[i])) {
      throw new Error(`${label} contains non-finite value at index ${i}.`);
    }
  }
}

// ===== Content Embeddings =====

export async function getContentEmbeddingMongo(
  contentId: number,
  deps: DiscoveryRepoDeps = {}
): Promise<ContentEmbeddingDoc | null> {
  const db = getDb(deps);
  const col = getMongoCollection<ContentEmbeddingDoc>(MONGO_COLLECTIONS.contentEmbeddings, db);
  return col.findOne({ contentId });
}

export async function loadContentEmbeddingSourceMongo(
  contentId: number,
  deps: DiscoveryRepoDeps = {}
) {
  const db = getDb(deps);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const catsCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);
  const subjsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, db);
  const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, db);

  const row = await contentsCol.findOne({ id: contentId });
  if (!row || row.deletedAt) return null;

  const [creator, category, subject, tagDocs] = await Promise.all([
    usersCol.findOne({ id: row.creatorId }, { projection: { id: 1, name: 1 } }),
    row.categoryId != null
      ? catsCol.findOne({ id: row.categoryId }, { projection: { id: 1, name: 1 } })
      : Promise.resolve(null),
    row.subjectId != null
      ? subjsCol.findOne({ id: row.subjectId }, { projection: { id: 1, name: 1 } })
      : Promise.resolve(null),
    tagsCol.find({ contentId }, { projection: { tag: 1 } }).toArray(),
  ]);

  if (!creator) return null;

  return {
    id: row.id,
    title: row.title,
    shortDescription: row.shortDescription,
    authorName: row.authorName,
    publisherName: row.publisherName,
    contentType: row.contentType,
    language: row.language,
    classLevel: row.classLevel,
    chapter: row.chapter,
    topic: row.topic,
    chapterOrder: row.chapterOrder,
    studyLabel: row.studyLabel,
    status: row.status,
    deletedAt: row.deletedAt,
    creatorName: creator.name,
    categoryName: category?.name ?? null,
    subjectName: subject?.name ?? null,
    tags: tagDocs.map((t) => t.tag),
  };
}

/**
 * Upserts a content embedding with stale-job fencing:
 * - Rejects invalid/non-finite vectors or dimension mismatch.
 * - Refuses to overwrite a newer embedding (`existing.updatedAt > jobStartedAt`).
 * - Prevents duplicate documents per `contentId`.
 */
export async function upsertContentEmbeddingMongo(
  params: {
    contentId: number;
    metadataHash: string;
    embeddingModel: string;
    vector: number[];
    fallbackVector: number[];
    normalizedDoc: string;
    extractedMeta: Record<string, unknown>;
    jobStartedAt?: Date;
    now?: Date;
  },
  deps: DiscoveryRepoDeps = {}
): Promise<{ status: 'upserted' | 'skipped_stale' | 'skipped_unchanged'; dimensions: number }> {
  assertValidVector(params.vector, 'vector');
  assertValidVector(params.fallbackVector, 'fallbackVector');

  const db = getDb(deps);
  const col = getMongoCollection<ContentEmbeddingDoc>(MONGO_COLLECTIONS.contentEmbeddings, db);
  const now = params.now ?? new Date();
  const jobStartedAt = params.jobStartedAt ?? now;

  const existing = await col.findOne({ contentId: params.contentId });
  if (existing) {
    const existingUpdated =
      existing.updatedAt instanceof Date ? existing.updatedAt : new Date(existing.updatedAt || 0);
    if (existingUpdated.getTime() > jobStartedAt.getTime()) {
      return { status: 'skipped_stale', dimensions: existing.dimensions };
    }
    if (
      existing.metadataHash === params.metadataHash &&
      existing.embeddingModel === params.embeddingModel
    ) {
      return { status: 'skipped_unchanged', dimensions: existing.dimensions };
    }
  }

  const nextId = existing?.id ?? (await getNextSequenceId(MONGO_COLLECTIONS.contentEmbeddings, { db }));
  const filter = existing
    ? {
        contentId: params.contentId,
        updatedAt: { $lte: jobStartedAt },
      }
    : { contentId: params.contentId };

  const res = await col.updateOne(
    filter,
    {
      $set: {
        metadataHash: params.metadataHash,
        embeddingModel: params.embeddingModel,
        dimensions: params.vector.length,
        vectorJson: params.vector,
        fallbackVectorJson: params.fallbackVector,
        normalizedDoc: params.normalizedDoc,
        extractedMeta: params.extractedMeta,
        updatedAt: now,
      },
      $setOnInsert: {
        id: nextId,
        contentId: params.contentId,
        createdAt: now,
      },
    },
    { upsert: !existing }
  );

  if (existing && res.matchedCount === 0) {
    return { status: 'skipped_stale', dimensions: existing.dimensions };
  }

  return { status: 'upserted', dimensions: params.vector.length };
}

export async function deleteContentEmbeddingMongo(
  contentId: number,
  deps: DiscoveryRepoDeps = {}
): Promise<{ deletedCount: number }> {
  const db = getDb(deps);
  const col = getMongoCollection<ContentEmbeddingDoc>(MONGO_COLLECTIONS.contentEmbeddings, db);
  const res = await col.deleteOne({ contentId });
  return { deletedCount: res.deletedCount ?? 0 };
}

export async function listContentIdsMissingEmbeddingsMongo(
  desiredModel: string,
  deps: DiscoveryRepoDeps = {}
): Promise<number[]> {
  const db = getDb(deps);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const embedsCol = getMongoCollection<ContentEmbeddingDoc>(MONGO_COLLECTIONS.contentEmbeddings, db);

  const approved = await contentsCol
    .find({ status: 'approved', deletedAt: null }, { projection: { id: 1 } })
    .toArray();
  if (approved.length === 0) return [];
  const ids = approved.map((r) => r.id);

  const existing = await embedsCol
    .find({ contentId: { $in: ids } }, { projection: { contentId: 1, embeddingModel: 1 } })
    .toArray();
  const upToDate = new Set(
    existing.filter((e) => e.embeddingModel === desiredModel).map((e) => e.contentId)
  );
  return ids.filter((id) => !upToDate.has(id));
}

// ===== Discovery Content Lookup =====

export async function getApprovedDiscoveryContentMongo(
  contentId: number,
  deps: DiscoveryRepoDeps = {}
): Promise<{ id: number; title: string; durationSeconds: number | null } | null> {
  const db = getDb(deps);
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const row = await col.findOne(
    { id: contentId, status: 'approved', deletedAt: null },
    { projection: { id: 1, title: 1, durationSeconds: 1 } }
  );
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    durationSeconds: row.durationSeconds ?? null,
  };
}

// ===== Watch Progress (private per user, atomic monotonic max updates) =====

export async function getWatchProgressMongo(
  userId: number,
  contentId: number,
  deps: DiscoveryRepoDeps = {}
): Promise<VideoWatchProgressDoc | null> {
  const db = getDb(deps);
  const col = getMongoCollection<VideoWatchProgressDoc>(MONGO_COLLECTIONS.videoWatchProgress, db);
  return col.findOne({ userId, contentId });
}

export async function upsertWatchProgressMongo(
  params: {
    userId: number;
    contentId: number;
    watchedSeconds: number;
    durationSeconds: number;
    lastPositionSeconds: number;
    completedEvent: boolean;
    contentDurationSeconds?: number | null;
    now?: Date;
  },
  deps: DiscoveryRepoDeps = {}
): Promise<VideoWatchProgressDoc> {
  const db = getDb(deps);
  const col = getMongoCollection<VideoWatchProgressDoc>(MONGO_COLLECTIONS.videoWatchProgress, db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const now = params.now ?? new Date();

  const rawWatched = Math.max(0, Math.round(Number(params.watchedSeconds || 0)));
  const rawDuration = Math.max(0, Math.round(Number(params.durationSeconds || 0)));
  const rawPosition = Math.max(0, Math.round(Number(params.lastPositionSeconds ?? rawWatched)));

  const existing = await col.findOne({ userId: params.userId, contentId: params.contentId });

  const effectiveDuration =
    rawDuration > 0 ? rawDuration : existing?.durationSeconds || params.contentDurationSeconds || 0;
  const computedPercent = params.completedEvent
    ? 100
    : effectiveDuration > 0
      ? Math.min(100, Math.max(0, Math.round((rawPosition / effectiveDuration) * 100)))
      : existing?.progressPercent || 0;

  const isCompleted = Boolean(
    existing?.completed ||
      params.completedEvent ||
      (effectiveDuration > 0 && computedPercent >= 90)
  );
  const targetPercent = isCompleted ? Math.max(90, computedPercent) : computedPercent;
  const nextPosition = isCompleted && params.completedEvent ? 0 : rawPosition;
  const completedAt = existing?.completedAt || (isCompleted ? now : null);

  const nextId = existing?.id ?? (await getNextSequenceId(MONGO_COLLECTIONS.videoWatchProgress, { db }));

  // Atomic monotonic max for watchedSeconds & progressPercent prevents stale concurrent regression
  await col.updateOne(
    { userId: params.userId, contentId: params.contentId },
    {
      $max: {
        watchedSeconds: rawWatched,
        progressPercent: targetPercent,
        durationSeconds: effectiveDuration,
      },
      $set: {
        lastPositionSeconds: nextPosition,
        completed: isCompleted,
        completedAt,
        updatedAt: now,
      },
      $setOnInsert: {
        id: nextId,
        userId: params.userId,
        contentId: params.contentId,
        createdAt: now,
      },
    },
    { upsert: true }
  );

  // Backfill detected video duration if missing on content document
  if (!params.contentDurationSeconds && rawDuration >= 10) {
    await contentsCol
      .updateOne(
        { id: params.contentId, $or: [{ durationSeconds: null }, { durationSeconds: { $exists: false } }] },
        { $set: { durationSeconds: rawDuration } }
      )
      .catch(() => {});
  }

  const saved = await col.findOne({ userId: params.userId, contentId: params.contentId });
  if (!saved) {
    throw new Error('Failed to load saved watch progress.');
  }
  return saved;
}

export async function listContinueWatchingRowsMongo(
  userId: number,
  limit = 6,
  excludeContentId?: number,
  deps: DiscoveryRepoDeps = {}
): Promise<VideoWatchProgressDoc[]> {
  const db = getDb(deps);
  const col = getMongoCollection<VideoWatchProgressDoc>(MONGO_COLLECTIONS.videoWatchProgress, db);
  const filter: Record<string, unknown> = {
    userId,
    completed: false,
    progressPercent: { $gt: 0, $lt: 100 },
  };
  if (excludeContentId != null) {
    filter.contentId = { $ne: excludeContentId };
  }
  return col
    .find(filter)
    .sort({ updatedAt: -1 })
    .limit(Math.max(1, Math.min(24, limit * 2)))
    .toArray();
}

// ===== Recommendation Events =====

export async function recordRecommendationEventMongo(
  params: {
    userId: number | null;
    sourceContentId: number | null;
    targetContentId: number;
    section: string;
    eventType: 'click' | 'impression';
    eventKey?: string;
    now?: Date;
  },
  deps: DiscoveryRepoDeps = {}
): Promise<{ recorded: boolean; deduplicated?: boolean; id?: number }> {
  const db = getDb(deps);
  const col = getMongoCollection<RecommendationEventDoc>(MONGO_COLLECTIONS.recommendationEvents, db);
  const now = params.now ?? new Date();
  const safeSection = String(params.section || 'relatedVideos').trim().slice(0, 60);

  if (params.eventKey) {
    const existing = await col.findOne({ eventKey: params.eventKey } as Record<string, unknown>);
    if (existing) {
      return { recorded: false, deduplicated: true, id: existing.id };
    }
  }

  const id = await getNextSequenceId(MONGO_COLLECTIONS.recommendationEvents, { db });
  const doc: RecommendationEventDoc & { eventKey?: string } = {
    id,
    userId: params.userId,
    sourceContentId: params.sourceContentId,
    targetContentId: params.targetContentId,
    section: safeSection,
    eventType: params.eventType,
    createdAt: now,
    ...(params.eventKey ? { eventKey: params.eventKey } : {}),
  };
  await col.insertOne(doc);
  return { recorded: true, id };
}
