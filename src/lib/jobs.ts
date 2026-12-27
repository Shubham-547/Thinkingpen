import type { Db } from 'mongodb';
import { getMongoCollection } from '../db/mongo/client.ts';
import { MONGO_COLLECTIONS } from '../db/mongo/collections.ts';
import { getNextSequenceId } from '../db/mongo/counters.ts';
import type { ContentDoc, ContentViewEventDoc } from '../db/mongo/types.ts';

type JobFn = () => Promise<void>;

interface QueuedJob {
  name: string;
  fn: JobFn;
}

const MAX_CONCURRENCY = 2;
const MAX_QUEUE_LENGTH = 200;
const queue: QueuedJob[] = [];
let activeJobs = 0;

function pumpQueue(): void {
  while (activeJobs < MAX_CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!;
    activeJobs += 1;
    // Defer to next tick so incoming HTTP requests always take priority
    setImmediate(async () => {
      try {
        await job.fn();
      } catch (err) {
        console.warn(`[bg-job:${job.name}] failed:`, (err as Error).message);
      } finally {
        activeJobs -= 1;
        pumpQueue();
      }
    });
  }
}

/**
 * Enqueues a non-blocking background job (e.g., thumbnail generation, cache refresh)
 * with bounded concurrency so the main HTTP event loop stays fast on 512MB/1vCPU hosts.
 */
export function enqueueBackgroundJob(name: string, fn: JobFn): boolean {
  if (queue.length >= MAX_QUEUE_LENGTH) {
    return false;
  }
  queue.push({ name, fn });
  pumpQueue();
  return true;
}

// ===== BATCHED ASYNC VIEW COUNTER & EVENT FLUSHER =====
// Accumulates content view increments & timestamped view events in memory and flushes to MongoDB every 5s.
export interface QueuedViewEventMeta {
  userId?: number | null;
  visitorHash?: string | null;
  referrerSource?: string | null;
  referrerLabel?: string | null;
}

interface BufferedViewEvent {
  contentId: number;
  userId: number | null;
  visitorHash: string | null;
  referrerSource: string | null;
  referrerLabel: string | null;
  createdAt: Date;
}

const pendingViews = new Map<number, number>();
let pendingViewEvents: BufferedViewEvent[] = [];
const MAX_BUFFERED_VIEW_EVENTS = 2500;
let flushingViews = false;
let viewFlushTimer: ReturnType<typeof setInterval> | null = null;

export function getViewFlushBackendMode(): {
  contentViewsBackend: 'mongodb';
  viewEventsBackend: 'mongodb';
} {
  return {
    contentViewsBackend: 'mongodb',
    viewEventsBackend: 'mongodb',
  };
}

export function queueContentView(contentId: number, meta?: QueuedViewEventMeta): void {
  if (!Number.isInteger(contentId) || contentId <= 0) return;
  pendingViews.set(contentId, (pendingViews.get(contentId) || 0) + 1);
  if (pendingViewEvents.length < MAX_BUFFERED_VIEW_EVENTS) {
    pendingViewEvents.push({
      contentId,
      userId: meta?.userId ?? null,
      visitorHash: meta?.visitorHash ?? null,
      referrerSource: meta?.referrerSource ?? null,
      referrerLabel: meta?.referrerLabel ?? null,
      createdAt: new Date(),
    });
  }
}

export async function flushPendingViews(options?: {
  mongoDb?: Db;
}): Promise<number> {
  if (flushingViews || (pendingViews.size === 0 && pendingViewEvents.length === 0)) return 0;
  flushingViews = true;

  const batch = Array.from(pendingViews.entries());
  pendingViews.clear();
  const eventBatch = pendingViewEvents;
  pendingViewEvents = [];

  let viewsFlushed = false;
  let eventsFlushed = false;

  try {
    if (batch.length > 0) {
      const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, options?.mongoDb);
      for (const [id, inc] of batch) {
        await col.updateOne({ id }, { $inc: { viewsCount: inc } });
      }
    }
    viewsFlushed = true;

    if (eventBatch.length > 0) {
      const col = getMongoCollection<ContentViewEventDoc>(
        MONGO_COLLECTIONS.contentViewEvents,
        options?.mongoDb
      );
      const docs: ContentViewEventDoc[] = [];
      for (const ev of eventBatch) {
        const id = await getNextSequenceId(MONGO_COLLECTIONS.contentViewEvents, {
          db: options?.mongoDb,
        });
        docs.push({
          id,
          contentId: ev.contentId,
          userId: ev.userId,
          visitorHash: ev.visitorHash,
          referrerSource: ev.referrerSource,
          referrerLabel: ev.referrerLabel,
          createdAt: ev.createdAt,
        });
      }
      await col.insertMany(docs);
    }
    eventsFlushed = true;

    return batch.length;
  } catch (err) {
    // Re-queue only failed portions so view counts/events are not silently lost or duplicated
    if (!viewsFlushed) {
      for (const [id, inc] of batch) {
        pendingViews.set(id, (pendingViews.get(id) || 0) + inc);
      }
    }
    if (!eventsFlushed && pendingViewEvents.length + eventBatch.length <= MAX_BUFFERED_VIEW_EVENTS) {
      pendingViewEvents.unshift(...eventBatch);
    }
    console.warn('Batched view flush retry scheduled:', (err as Error).message);
    return 0;
  } finally {
    flushingViews = false;
  }
}

export function startViewFlushTimer(): void {
  if (viewFlushTimer) return;
  viewFlushTimer = setInterval(() => {
    flushPendingViews().catch(() => {});
  }, 5_000);
  viewFlushTimer.unref?.();
}

export function stopViewFlushTimer(): void {
  if (viewFlushTimer) {
    clearInterval(viewFlushTimer);
    viewFlushTimer = null;
  }
}

export function isViewFlushTimerActive(): boolean {
  return Boolean(viewFlushTimer);
}

startViewFlushTimer();

export function getJobQueueStats() {
  return {
    activeJobs,
    queuedJobs: queue.length,
    pendingViewTargets: pendingViews.size,
    pendingViewEvents: pendingViewEvents.length,
  };
}

