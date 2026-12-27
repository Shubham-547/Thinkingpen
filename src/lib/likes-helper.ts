import { getUserLikedContentIdsMongo } from '../db/mongo/repositories/community.ts';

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

  return getUserLikedContentIdsMongo(userId, uniqueIds);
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
