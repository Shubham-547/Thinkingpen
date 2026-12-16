import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { likes } from '../db/schema.ts';

/**
 * Fetches the subset of `contentIds` currently liked by `userId`.
 * Returns an empty Set for guests or empty lists.
 */
export async function getUserLikedContentIds(
  userId: number | undefined | null,
  contentIds: number[]
): Promise<Set<number>> {
  if (!userId || !Array.isArray(contentIds) || contentIds.length === 0) {
    return new Set<number>();
  }
  const uniqueIds = Array.from(
    new Set(contentIds.filter((id) => Number.isInteger(id) && id > 0))
  );
  if (uniqueIds.length === 0) return new Set<number>();

  const rows = await db
    .select({ contentId: likes.contentId })
    .from(likes)
    .where(and(eq(likes.userId, userId), inArray(likes.contentId, uniqueIds)));

  return new Set(rows.map((r) => r.contentId));
}

/**
 * Shallow-clones each item with per-request `isLiked` so shared catalog caches are never mutated.
 */
export async function attachUserLikeState<T extends { id: number }>(
  items: T[],
  userId?: number | null
): Promise<Array<T & { isLiked: boolean }>> {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }
  const likedSet = await getUserLikedContentIds(
    userId,
    items.map((item) => item.id)
  );
  return items.map((item) => ({
    ...item,
    isLiked: likedSet.has(item.id),
  }));
}
