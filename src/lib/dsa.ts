/**
 * Core Data Structures & Algorithms (DSA) utilities for ScholarPress backend performance:
 * - Bounded LRU Cache with O(1) get/set/promotion and TTL expiry
 * - Bounded Min-Heap Top-K selector: O(N log K) time, O(K) memory vs O(N log N) full sort
 * - Rolling-row Damerau-Levenshtein edit distance: O(|a|*|b|) time, O(|b|) space (zero 2D heap allocs)
 */

export class LruCache<K, V> {
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly map = new Map<K, { value: V; expiresAt: number }>();

  constructor(maxEntries: number, defaultTtlMs: number) {
    this.maxEntries = Math.max(1, maxEntries);
    this.defaultTtlMs = Math.max(0, defaultTtlMs);
  }

  get size(): number {
    return this.map.size;
  }

  get(key: K): V | null {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return null;
    }
    // Promote to most-recently-used in O(1)
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V, ttlMs = this.defaultTtlMs): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    const expiresAt = ttlMs > 0 ? Date.now() + ttlMs : 0;
    this.map.set(key, { value, expiresAt });
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

/**
 * Selects the top-K items according to a standard `Array.prototype.sort` comparator
 * (where `compare(a, b) < 0` means `a` ranks earlier/better than `b`),
 * running in O(N log K) time and O(K) space using a binary heap.
 *
 * The worst element among the kept Top-K sits at heap[0] (the element where
 * `compare(worst, x) > 0` for better elements `x`), so replacing the root when a
 * strictly better element arrives preserves exact top-K equivalence to full sort.
 */
export function selectTopK<T>(
  items: Iterable<T>,
  k: number,
  compare: (a: T, b: T) => number
): T[] {
  if (k <= 0) return [];
  const heap: T[] = [];

  // Max-heap with respect to `compare` (so the worst kept element is at index 0: compare(a, b) > 0 means a is worse)
  const siftUp = (idx: number) => {
    let i = idx;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (compare(heap[i], heap[p]) > 0) {
        const tmp = heap[i];
        heap[i] = heap[p];
        heap[p] = tmp;
        i = p;
      } else {
        break;
      }
    }
  };

  const siftDown = (idx: number) => {
    let i = idx;
    const n = heap.length;
    while (true) {
      const l = (i << 1) + 1;
      const r = l + 1;
      let worst = i;
      if (l < n && compare(heap[l], heap[worst]) > 0) worst = l;
      if (r < n && compare(heap[r], heap[worst]) > 0) worst = r;
      if (worst === i) break;
      const tmp = heap[i];
      heap[i] = heap[worst];
      heap[worst] = tmp;
      i = worst;
    }
  };

  for (const item of items) {
    if (heap.length < k) {
      heap.push(item);
      siftUp(heap.length - 1);
    } else if (compare(item, heap[0]) < 0) {
      heap[0] = item;
      siftDown(0);
    }
  }

  heap.sort(compare);
  return heap;
}

// Pre-allocated rolling rows for O(|b|) space Damerau-Levenshtein (bounded to single-threaded Node event loop)
const DL_MAX_WORD_LEN = 64;
const dlPrev2 = new Int32Array(DL_MAX_WORD_LEN + 2);
const dlPrev1 = new Int32Array(DL_MAX_WORD_LEN + 2);
const dlCurr = new Int32Array(DL_MAX_WORD_LEN + 2);

/**
 * Optimal string alignment (restricted Damerau-Levenshtein) distance with early exit,
 * using pre-allocated typed arrays to eliminate per-call 2D array heap allocations.
 */
export function damerauLevenshteinFast(a: string, b: string, maxDist = 2): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (la === 0) return lb;
  if (lb === 0) return la;

  if (la > DL_MAX_WORD_LEN || lb > DL_MAX_WORD_LEN) {
    // Rare long-token fallback
    let p2 = new Int32Array(lb + 1);
    let p1 = new Int32Array(lb + 1);
    let cur = new Int32Array(lb + 1);
    for (let j = 0; j <= lb; j += 1) p1[j] = j;
    for (let i = 1; i <= la; i += 1) {
      cur[0] = i;
      let rowMin = cur[0];
      const ai = a.charCodeAt(i - 1);
      for (let j = 1; j <= lb; j += 1) {
        const cost = ai === b.charCodeAt(j - 1) ? 0 : 1;
        let val = Math.min(p1[j] + 1, cur[j - 1] + 1, p1[j - 1] + cost);
        if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
          val = Math.min(val, p2[j - 2] + cost);
        }
        cur[j] = val;
        if (val < rowMin) rowMin = val;
      }
      if (rowMin > maxDist) return maxDist + 1;
      const tmp = p2;
      p2 = p1;
      p1 = cur;
      cur = tmp;
    }
    return p1[lb];
  }

  let p2 = dlPrev2;
  let p1 = dlPrev1;
  let cur = dlCurr;
  for (let j = 0; j <= lb; j += 1) p1[j] = j;

  for (let i = 1; i <= la; i += 1) {
    cur[0] = i;
    let rowMin = cur[0];
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j += 1) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = p1[j] + 1;
      const ins = cur[j - 1] + 1;
      const sub = p1[j - 1] + cost;
      if (ins < val) val = ins;
      if (sub < val) val = sub;
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        const trans = p2[j - 2] + cost;
        if (trans < val) val = trans;
      }
      cur[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = p2;
    p2 = p1;
    p1 = cur;
    cur = tmp;
  }

  return p1[lb];
}

export function extractTokenTrigrams(token: string): string[] {
  if (token.length < 3) return [];
  const p = ` ${token} `;
  const out: string[] = [];
  for (let i = 0; i <= p.length - 3; i += 1) {
    out.push(p.slice(i, i + 3));
  }
  return out;
}
