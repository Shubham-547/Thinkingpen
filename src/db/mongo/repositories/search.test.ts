import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from 'mongodb';
import {
  MONGO_COLLECTIONS,
  MONGO_INDEX_DEFINITIONS,
  MONGO_VALIDATORS,
  MongoConfigError,
  clearSearchHistoryMongo,
  deleteSearchHistoryEntryMongo,
  getAuthDbBackend,
  getCatalogDbBackend,
  getContentDbBackend,
  getSearchDbBackend,
  getSearchHistoryMongo,
  getSmartSuggestionsMongo,
  getUserPersonalizationSignalsMongo,
  isMongoSearchUnavailableError,
  loadCreatorPendingHistoryMongo,
  logSearchHistoryEntryMongo,
  recordSearchHistoryClickMongo,
  runCreatorDraftSmartSearchMongo,
  runCreatorPendingSmartSearchMongo,
  runSmartSearchMongo,
  updateSearchPreferencesMongo,
} from '../index.ts';

type Doc = Record<string, any>;

/**
 * In-memory MongoDB mock harness for Sub-Phase E (Search) UNIT testing ONLY.
 * Does NOT connect to MongoDB Atlas or PostgreSQL.
 */
function createMockSearchMongoHarness() {
  const store = new Map<string, Doc[]>();

  function getRows(name: string): Doc[] {
    let rows = store.get(name);
    if (!rows) {
      rows = [];
      store.set(name, rows);
    }
    return rows;
  }

  function clone<T>(val: T): T {
    if (val instanceof Date) return new Date(val.getTime()) as T;
    if (Array.isArray(val)) return val.map(clone) as T;
    if (val && typeof val === 'object') {
      const out: Doc = {};
      for (const [k, v] of Object.entries(val as Doc)) out[k] = clone(v);
      return out as T;
    }
    return val;
  }

  function compareValues(a: any, b: any): number {
    const av = a instanceof Date ? a.getTime() : a;
    const bv = b instanceof Date ? b.getTime() : b;
    if (av === bv) return 0;
    if (av === null || av === undefined) return -1;
    if (bv === null || bv === undefined) return 1;
    if (typeof av === 'number' && typeof bv === 'number') return av - bv;
    return String(av).localeCompare(String(bv));
  }

  function matches(doc: Doc, filter: Doc = {}): boolean {
    for (const [key, cond] of Object.entries(filter)) {
      const val = doc[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        for (const [op, opVal] of Object.entries(cond as Doc)) {
          if (op === '$ne') {
            if (val === opVal) return false;
          } else if (op === '$in') {
            if (!(opVal as any[]).includes(val)) return false;
          } else if (op === '$nin') {
            if ((opVal as any[]).includes(val)) return false;
          } else if (op === '$gt') {
            if (!(val > opVal)) return false;
          } else if (op === '$gte') {
            if (!(val >= opVal)) return false;
          } else {
            throw new Error(`Unsupported mock operator: ${op}`);
          }
        }
      } else {
        if (cond === null) {
          if (val !== null && val !== undefined) return false;
        } else if (val !== cond) {
          return false;
        }
      }
    }
    return true;
  }

  function applyProjection(doc: Doc, projection?: Doc): Doc {
    if (!projection) return clone(doc);
    const out: Doc = {};
    const keys = Object.keys(projection).filter((k) => k !== '_id');
    if (keys.length === 0) {
      for (const [k, v] of Object.entries(doc)) {
        if (k === '_id' && projection._id === 0) continue;
        out[k] = clone(v);
      }
      return out;
    }
    for (const k of keys) {
      if (projection[k] === 1 && k in doc) {
        out[k] = clone(doc[k]);
      }
    }
    return out;
  }

  function sortRows(rows: Doc[], sortSpec: Doc): Doc[] {
    const entries = Object.entries(sortSpec);
    return [...rows].sort((a, b) => {
      for (const [field, dir] of entries) {
        const cmp = compareValues(a[field], b[field]);
        if (cmp !== 0) return dir === -1 ? -cmp : cmp;
      }
      return 0;
    });
  }

  function evalGroupExpr(docs: Doc[], expr: any): any {
    if (expr && typeof expr === 'object' && '$sum' in expr) {
      const s = expr.$sum;
      if (s === 1) return docs.length;
      if (s && typeof s === 'object' && '$cond' in s) {
        const [condExpr, thenVal, elseVal] = s.$cond;
        let sum = 0;
        for (const d of docs) {
          let ok = false;
          if (condExpr && '$eq' in condExpr) {
            const [lhs, rhs] = condExpr.$eq;
            const lv = typeof lhs === 'string' && lhs.startsWith('$') ? d[lhs.slice(1)] : lhs;
            const rv = typeof rhs === 'string' && rhs.startsWith('$') ? d[rhs.slice(1)] : rhs;
            ok = lv === rv;
          }
          sum += ok ? thenVal : elseVal;
        }
        return sum;
      }
    }
    return null;
  }

  const db = {
    collection(name: string) {
      return {
        find(filter: Doc = {}, opts?: { projection?: Doc }) {
          let results = getRows(name).filter((d) => matches(d, filter));
          let sortSpec: Doc | null = null;
          let maxRows: number | null = null;
          const cursor = {
            sort(spec: Doc) {
              sortSpec = spec;
              return cursor;
            },
            limit(n: number) {
              maxRows = n;
              return cursor;
            },
            async toArray() {
              let out = sortSpec ? sortRows(results, sortSpec) : results;
              if (maxRows !== null) out = out.slice(0, maxRows);
              return out.map((d) => applyProjection(d, opts?.projection));
            },
          };
          return cursor;
        },
        async findOne(filter: Doc = {}, opts?: { projection?: Doc }) {
          const found = getRows(name).find((d) => matches(d, filter));
          return found ? applyProjection(found, opts?.projection) : null;
        },
        async insertOne(doc: Doc) {
          getRows(name).push(clone(doc));
          return { acknowledged: true, insertedId: doc.id };
        },
        async updateOne(filter: Doc, update: Doc, opts?: { upsert?: boolean }) {
          const rows = getRows(name);
          const idx = rows.findIndex((d) => matches(d, filter));
          if (idx >= 0) {
            const target = rows[idx];
            if (update.$set) {
              for (const [k, v] of Object.entries(update.$set)) target[k] = clone(v);
            }
            if (update.$inc) {
              for (const [k, v] of Object.entries(update.$inc)) {
                target[k] = Number(target[k] || 0) + Number(v);
              }
            }
            return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
          }
          if (opts?.upsert) {
            const created: Doc = {};
            if (update.$setOnInsert) {
              for (const [k, v] of Object.entries(update.$setOnInsert)) created[k] = clone(v);
            }
            if (update.$set) {
              for (const [k, v] of Object.entries(update.$set)) created[k] = clone(v);
            }
            if (update.$inc) {
              for (const [k, v] of Object.entries(update.$inc)) {
                created[k] = Number(created[k] || 0) + Number(v);
              }
            }
            rows.push(created);
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
          }
          return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
        },
        async findOneAndUpdate(filter: Doc, update: Doc, opts?: { upsert?: boolean; returnDocument?: string }) {
          const rows = getRows(name);
          let target = rows.find((d) => matches(d, filter));
          if (!target && opts?.upsert) {
            target = { ...clone(filter), seq: 0 };
            rows.push(target);
          }
          if (!target) return null;
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
              target[k] = Number(target[k] || 0) + Number(v);
            }
          }
          if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) target[k] = clone(v);
          }
          return clone(target);
        },
        async deleteOne(filter: Doc) {
          const rows = getRows(name);
          const idx = rows.findIndex((d) => matches(d, filter));
          if (idx >= 0) {
            rows.splice(idx, 1);
            return { deletedCount: 1 };
          }
          return { deletedCount: 0 };
        },
        async deleteMany(filter: Doc) {
          const rows = getRows(name);
          const keep = rows.filter((d) => !matches(d, filter));
          const deletedCount = rows.length - keep.length;
          store.set(name, keep);
          return { deletedCount };
        },
        aggregate(pipeline: Doc[]) {
          return {
            async toArray() {
              let data = getRows(name).map((d) => clone(d));
              for (const stage of pipeline) {
                if (stage.$match) {
                  data = data.filter((d) => matches(d, stage.$match));
                } else if (stage.$group) {
                  const idField = String(stage.$group._id || '').replace(/^\$/, '');
                  const groups = new Map<any, Doc[]>();
                  for (const d of data) {
                    const key = d[idField];
                    const list = groups.get(key) || [];
                    list.push(d);
                    groups.set(key, list);
                  }
                  const out: Doc[] = [];
                  for (const [gKey, docs] of groups.entries()) {
                    const rec: Doc = { _id: gKey };
                    for (const [field, expr] of Object.entries(stage.$group)) {
                      if (field === '_id') continue;
                      rec[field] = evalGroupExpr(docs, expr);
                    }
                    out.push(rec);
                  }
                  data = out;
                } else if (stage.$sort) {
                  data = sortRows(data, stage.$sort);
                } else if (typeof stage.$limit === 'number') {
                  data = data.slice(0, stage.$limit);
                } else {
                  throw new Error(`Unsupported mock aggregate stage: ${Object.keys(stage).join(',')}`);
                }
              }
              return data;
            },
          };
        },
      };
    },
  } as unknown as Db;

  return {
    db,
    store,
    seed(name: string, docs: Doc[]) {
      store.set(name, docs.map((d) => clone(d)));
    },
    getAll(name: string) {
      return getRows(name).map((d) => clone(d));
    },
  };
}

function seedBaseCatalog(h: ReturnType<typeof createMockSearchMongoHarness>) {
  const now = new Date('2026-12-01T10:00:00.000Z');
  const older = new Date('2026-10-01T10:00:00.000Z');

  h.seed(MONGO_COLLECTIONS.users, [
    { id: 1, name: 'Dr. Sharma', avatarUrl: null },
    { id: 2, name: 'Prof. Mehta', avatarUrl: null },
  ]);

  h.seed(MONGO_COLLECTIONS.categories, [
    { id: 10, name: 'School Education', slug: 'school-education', displayOrder: 1, isFeatured: true, description: null, createdAt: now },
    { id: 20, name: 'Computer Science', slug: 'computer-science', displayOrder: 2, isFeatured: true, description: null, createdAt: now },
  ]);

  h.seed(MONGO_COLLECTIONS.subjects, [
    { id: 100, categoryId: 10, name: 'Physics', slug: 'physics', description: null, createdAt: now },
    { id: 101, categoryId: 10, name: 'Mathematics', slug: 'mathematics', description: null, createdAt: now },
    { id: 102, categoryId: 20, name: 'Algorithms', slug: 'algorithms', description: null, createdAt: now },
  ]);

  h.seed(MONGO_COLLECTIONS.contents, [
    {
      id: 1001,
      creatorId: 1,
      title: 'Class 12 Physics Chapter 1 Electrostatics Full Explanation',
      slug: 'class-12-physics-ch1-electrostatics',
      authorName: 'Dr. Sharma',
      publisherName: 'ScholarPress',
      shortDescription: 'Complete NCERT Class 12 Physics Electrostatics notes with numericals and derivations.',
      coverImageUrl: null,
      contentType: 'Video Lectures',
      language: 'English',
      pricePaise: 0,
      isFree: true,
      isFeatured: true,
      status: 'approved',
      visibility: 'public',
      deletedAt: null,
      viewsCount: 520,
      likesCount: 40,
      purchasesCount: 0,
      avgRatingHundredths: 480,
      reviewsCount: 12,
      readingTimeMins: 25,
      durationSeconds: 1500,
      categoryId: 10,
      subjectId: 100,
      classLevel: 'Class 12',
      chapter: 'Chapter 1',
      topic: 'Electrostatics',
      chapterOrder: 1,
      studyLabel: 'Full Chapter',
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 1002,
      creatorId: 2,
      title: 'Class 10 Mathematics Quadratic Equations Solutions',
      slug: 'class-10-math-quadratic-equations',
      authorName: 'Prof. Mehta',
      publisherName: null,
      shortDescription: 'Exercise solutions for quadratic equations with step-by-step proofs.',
      coverImageUrl: null,
      contentType: 'PDF / Documents',
      language: 'Hindi',
      pricePaise: 19900,
      isFree: false,
      isFeatured: false,
      status: 'approved',
      visibility: 'public',
      deletedAt: null,
      viewsCount: 180,
      likesCount: 15,
      purchasesCount: 22,
      avgRatingHundredths: 450,
      reviewsCount: 6,
      readingTimeMins: 8,
      durationSeconds: 480,
      categoryId: 10,
      subjectId: 101,
      classLevel: 'Class 10',
      chapter: 'Chapter 4',
      topic: 'Quadratic Equations',
      chapterOrder: 4,
      studyLabel: 'Exercise Solution',
      publishedAt: older,
      createdAt: older,
      updatedAt: older,
    },
    {
      id: 1003,
      creatorId: 1,
      title: 'Unlisted GATE Algorithms Revision Notes',
      slug: 'unlisted-gate-algorithms-revision',
      authorName: null,
      publisherName: null,
      shortDescription: 'Deep dive into dynamic programming and graph algorithms for GATE CS.',
      coverImageUrl: null,
      contentType: 'Notes',
      language: 'English',
      pricePaise: 9900,
      isFree: false,
      isFeatured: false,
      status: 'approved',
      visibility: 'unlisted',
      deletedAt: null,
      viewsCount: 95,
      likesCount: 8,
      purchasesCount: 4,
      avgRatingHundredths: 490,
      reviewsCount: 3,
      readingTimeMins: 45,
      durationSeconds: 2700,
      categoryId: 20,
      subjectId: 102,
      classLevel: 'GATE',
      chapter: 'Chapter 3',
      topic: 'Dynamic Programming',
      chapterOrder: 3,
      studyLabel: 'Revision',
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 1004,
      creatorId: 1,
      title: 'Private Physics Internal Draft',
      slug: 'private-physics-internal',
      authorName: null,
      publisherName: null,
      shortDescription: 'Must never appear in public or authenticated search.',
      coverImageUrl: null,
      contentType: 'Notes',
      language: 'English',
      pricePaise: 0,
      isFree: true,
      isFeatured: false,
      status: 'approved',
      visibility: 'private',
      deletedAt: null,
      viewsCount: 1000,
      likesCount: 99,
      purchasesCount: 0,
      avgRatingHundredths: 500,
      reviewsCount: 1,
      readingTimeMins: 10,
      durationSeconds: null,
      categoryId: 10,
      subjectId: 100,
      classLevel: 'Class 12',
      chapter: 'Chapter 2',
      topic: 'Capacitance',
      chapterOrder: 2,
      studyLabel: null,
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 1005,
      creatorId: 1,
      title: 'Soft Deleted Physics Notes',
      slug: 'deleted-physics-notes',
      authorName: null,
      publisherName: null,
      shortDescription: 'Deleted content must never appear in search.',
      coverImageUrl: null,
      contentType: 'Notes',
      language: 'English',
      pricePaise: 0,
      isFree: true,
      isFeatured: false,
      status: 'approved',
      visibility: 'public',
      deletedAt: now,
      viewsCount: 999,
      likesCount: 0,
      purchasesCount: 0,
      avgRatingHundredths: 0,
      reviewsCount: 0,
      readingTimeMins: 5,
      durationSeconds: null,
      categoryId: 10,
      subjectId: 100,
      classLevel: 'Class 12',
      chapter: 'Chapter 1',
      topic: 'Electrostatics',
      chapterOrder: 1,
      studyLabel: null,
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  h.seed(MONGO_COLLECTIONS.contentTags, [
    { id: 1, contentId: 1001, tag: 'electrostatics' },
    { id: 2, contentId: 1001, tag: 'ncert' },
    { id: 3, contentId: 1002, tag: 'quadratic' },
    { id: 4, contentId: 1003, tag: 'dynamic programming' },
  ]);

  h.seed(MONGO_COLLECTIONS.recommendationEvents, [
    { id: 1, userId: 1, sourceContentId: null, targetContentId: 1001, section: 'related', eventType: 'impression', createdAt: now },
    { id: 2, userId: 1, sourceContentId: null, targetContentId: 1001, section: 'related', eventType: 'impression', createdAt: now },
    { id: 3, userId: 1, sourceContentId: null, targetContentId: 1001, section: 'related', eventType: 'impression', createdAt: now },
    { id: 4, userId: 1, sourceContentId: null, targetContentId: 1001, section: 'related', eventType: 'click', createdAt: now },
  ]);
}

describe('Sub-Phase E: DB_SEARCH_BACKEND Mode & Schema Guards', () => {
  it('enforces MongoDB-only resolution across search and sibling modules', () => {
    assert.throws(() => getSearchDbBackend({}));
    assert.equal(getSearchDbBackend({ DB_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getSearchDbBackend({ DB_BACKEND: 'mongodb', DB_SEARCH_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getSearchDbBackend({ DB_BACKEND: 'mongodb', DB_SEARCH_BACKEND: 'mongo' }), 'mongodb');
    assert.throws(() => getSearchDbBackend({ DB_BACKEND: 'mongodb', DB_SEARCH_BACKEND: 'postgres' }));
    assert.equal(getAuthDbBackend({ DB_BACKEND: 'mongodb', DB_SEARCH_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getCatalogDbBackend({ DB_BACKEND: 'mongodb', DB_SEARCH_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getContentDbBackend({ DB_BACKEND: 'mongodb', DB_SEARCH_BACKEND: 'mongodb' }), 'mongodb');
  });

  it('declares search validators and indexes without changing existing contracts', () => {
    assert.ok(MONGO_VALIDATORS.length >= 16);
    const valCols = new Set(MONGO_VALIDATORS.map((v) => v.collection));
    assert.ok(valCols.has(MONGO_COLLECTIONS.userSearchHistory));
    assert.ok(valCols.has(MONGO_COLLECTIONS.contentEmbeddings));

    const idxNames = new Set(MONGO_INDEX_DEFINITIONS.map((i) => i.name));
    assert.ok(idxNames.has('idx_contents_search_public'));
    assert.ok(idxNames.has('idx_search_history_user_id'));
    assert.ok(idxNames.has('idx_search_history_user_created'));
    assert.ok(idxNames.has('uq_content_embeddings_content_id'));
  });

  it('classifies Mongo outage errors as retryable 503 candidates and rejects invalid inputs', async () => {
    assert.equal(isMongoSearchUnavailableError(new MongoConfigError('NOT_CONFIGURED', 'missing')), true);
    assert.equal(isMongoSearchUnavailableError(Object.assign(new Error('bad request'), { httpStatus: 400 })), false);

    const h = createMockSearchMongoHarness();
    await assert.rejects(() =>
      getSmartSuggestionsMongo({ $ne: '' } as unknown as string, undefined, { db: h.db })
    );
    await assert.rejects(() =>
      getSearchHistoryMongo(-5, 20, { db: h.db })
    );
    await assert.rejects(() =>
      recordSearchHistoryClickMongo(1, 0, 1001, { db: h.db })
    );
  });
});

describe('Sub-Phase E: Smart Search & Autocomplete (Mocked MongoDB)', () => {
  it('filters visibility (guest vs auth), excludes private/deleted content, and supports all filters & sorts', async () => {
    const h = createMockSearchMongoHarness();
    seedBaseCatalog(h);

    // Guest sees only public approved non-deleted (1001 & 1002)
    const guestRes = await runSmartSearchMongo({}, undefined, { db: h.db });
    assert.equal(guestRes.total, 2);
    assert.deepEqual(
      guestRes.items.map((i) => i.id).sort(),
      [1001, 1002]
    );
    // Money & rating converted accurately from integer minor units
    const paidItem = guestRes.items.find((i) => i.id === 1002)!;
    assert.equal(paidItem.priceInr, '199.00');
    assert.equal(paidItem.avgRating, '4.50');

    // Authenticated user sees unlisted (1003) too, still excluding private (1004) and deleted (1005)
    const authRes = await runSmartSearchMongo({}, 7, { db: h.db });
    assert.equal(authRes.total, 3);
    assert.deepEqual(
      authRes.items.map((i) => i.id).sort(),
      [1001, 1002, 1003]
    );

    // Hinglish / abbreviation normalization query
    const phyRes = await runSmartSearchMongo({ q: 'cl 12 phy ch 1' }, undefined, { db: h.db });
    assert.equal(phyRes.items[0]?.id, 1001);
    assert.equal(phyRes.parsedIntent.classLevel, 'Class 12');
    assert.equal(phyRes.parsedIntent.chapterOrder, 1);

    // Pricing, language, duration, teacher & classLevel structured filters
    const filteredPaid = await runSmartSearchMongo(
      { pricing: 'paid', language: 'Hindi', duration: 'short', teacher: 'Mehta' },
      undefined,
      { db: h.db }
    );
    assert.equal(filteredPaid.total, 1);
    assert.equal(filteredPaid.items[0].id, 1002);

    // Sorting modes
    const byPriceAsc = await runSmartSearchMongo({ sort: 'price_asc' }, 7, { db: h.db });
    assert.equal(byPriceAsc.items[0].id, 1001);
    const byPriceDesc = await runSmartSearchMongo({ sort: 'price_desc' }, 7, { db: h.db });
    assert.equal(byPriceDesc.items[0].id, 1002);
    const byPopular = await runSmartSearchMongo({ sort: 'popular' }, 7, { db: h.db });
    assert.equal(byPopular.items[0].id, 1001);
    const byRating = await runSmartSearchMongo({ sort: 'highest_rated' }, 7, { db: h.db });
    assert.equal(byRating.items[0].id, 1003);

    // Pagination
    const page1 = await runSmartSearchMongo({ sort: 'popular', limit: 1, offset: 0 }, 7, { db: h.db });
    assert.equal(page1.items.length, 1);
    assert.equal(page1.hasMore, true);
    const page2 = await runSmartSearchMongo({ sort: 'popular', limit: 1, offset: 1 }, 7, { db: h.db });
    assert.equal(page2.items.length, 1);
    assert.notEqual(page2.items[0].id, page1.items[0].id);

    // Typo correction & fallback suggestions when exact match is 0
    const typoRes = await runSmartSearchMongo({ q: 'electrostatcs' }, undefined, { db: h.db });
    assert.ok(typoRes.total >= 1 || typoRes.alternativeQueries.length > 0);
  });

  it('returns categorized autocomplete suggestions with popular queries & user recent searches', async () => {
    const h = createMockSearchMongoHarness();
    seedBaseCatalog(h);
    const now = new Date();
    h.seed(MONGO_COLLECTIONS.userProfiles, [
      { id: 1, userId: 7, personalizationEnabled: true, languagePreference: 'English', updatedAt: now },
    ]);
    h.seed(MONGO_COLLECTIONS.userSearchHistory, [
      { id: 1, userId: 7, query: 'Electrostatics Notes', normalizedQuery: 'electrostatics notes', resultsCount: 3, clickedContentId: null, createdAt: now },
      { id: 2, userId: 8, query: 'Quadratic Equations', normalizedQuery: 'quadratic equations', resultsCount: 2, clickedContentId: null, createdAt: now },
      { id: 3, userId: 9, query: 'Quadratic Equations', normalizedQuery: 'quadratic equations', resultsCount: 2, clickedContentId: null, createdAt: now },
    ]);

    const emptySugg = await getSmartSuggestionsMongo('', 7, { db: h.db });
    assert.deepEqual(emptySugg.recentSearches, ['Electrostatics Notes']);
    assert.ok(emptySugg.popularSearches.includes('Quadratic Equations'));

    const typedSugg = await getSmartSuggestionsMongo('phys', 7, { db: h.db });
    assert.ok(typedSugg.matchingVideos.some((v) => v.id === 1001));
    assert.ok(typedSugg.subjects.some((s) => s.slug === 'physics'));
  });
});

describe('Sub-Phase E: Search History & Personalization Preferences (Mocked MongoDB)', () => {
  it('enforces personalizationEnabled, ordering, limits, and strict user ownership scoping', async () => {
    const h = createMockSearchMongoHarness();

    // User 7 logs a search (default personalization enabled with no profile doc yet)
    const id1 = await logSearchHistoryEntryMongo(
      { userId: 7, query: 'Newton Laws', filters: { subject: 'physics', pricing: 'all' }, resultsCount: 4 },
      { db: h.db }
    );
    assert.equal(id1, 1);

    const id2 = await logSearchHistoryEntryMongo(
      { userId: 8, query: 'Organic Chemistry', resultsCount: 2 },
      { db: h.db }
    );
    assert.equal(id2, 2);

    // Disable personalization for user 7 -> creates profile doc atomically
    const prefRes = await updateSearchPreferencesMongo(7, false, { db: h.db });
    assert.equal(prefRes.personalizationEnabled, false);

    // Subsequent logging for user 7 is skipped
    const skipped = await logSearchHistoryEntryMongo(
      { userId: 7, query: 'Thermodynamics', resultsCount: 5 },
      { db: h.db }
    );
    assert.equal(skipped, null);

    // Signals respect disabled flag
    const sigOff = await getUserPersonalizationSignalsMongo(7, { db: h.db });
    assert.equal(sigOff.personalizationEnabled, false);
    assert.equal(sigOff.recentQueries.length, 0);

    // History returns only user 7's entries + flag
    const hist7 = await getSearchHistoryMongo(7, 20, { db: h.db });
    assert.equal(hist7.personalizationEnabled, false);
    assert.equal(hist7.history.length, 1);
    assert.equal(hist7.history[0].query, 'Newton Laws');

    // Ownership check on click update: user 8 cannot update user 7's history entry
    const crossClick = await recordSearchHistoryClickMongo(8, id1!, 1001, { db: h.db });
    assert.equal(crossClick.matchedCount, 0);

    // Owner can update clickedContentId
    const ownClick = await recordSearchHistoryClickMongo(7, id1!, 1001, { db: h.db });
    assert.equal(ownClick.matchedCount, 1);
    const afterClick = await getSearchHistoryMongo(7, 20, { db: h.db });
    assert.equal(afterClick.history[0].clickedContentId, 1001);

    // Ownership check on single delete: user 8 cannot delete user 7's entry
    const crossDel = await deleteSearchHistoryEntryMongo(8, id1!, { db: h.db });
    assert.equal(crossDel.deletedCount, 0);

    // Clear all affects only user 7
    const clear7 = await clearSearchHistoryMongo(7, { db: h.db });
    assert.equal(clear7.deletedCount, 1);
    const hist8 = await getSearchHistoryMongo(8, 20, { db: h.db });
    assert.equal(hist8.history.length, 1);
    assert.equal(hist8.history[0].id, id2);
  });
});

describe('Sub-Phase E: Creator Draft & Pending Smart Search (Mocked MongoDB)', () => {
  it('strictly isolates drafts and pending items by creatorId and loads moderation history from MongoDB', async () => {
    const h = createMockSearchMongoHarness();
    const now = new Date('2026-12-10T12:00:00.000Z');
    const earlier = new Date('2026-12-05T12:00:00.000Z');

    h.seed(MONGO_COLLECTIONS.users, [
      { id: 1, name: 'Creator One', avatarUrl: null },
      { id: 2, name: 'Creator Two', avatarUrl: null },
    ]);
    h.seed(MONGO_COLLECTIONS.categories, [
      { id: 10, name: 'Science', slug: 'science', displayOrder: 1, isFeatured: true, description: null, createdAt: now },
    ]);
    h.seed(MONGO_COLLECTIONS.subjects, [
      { id: 100, categoryId: 10, name: 'Chemistry', slug: 'chemistry', description: null, createdAt: now },
    ]);
    h.seed(MONGO_COLLECTIONS.contents, [
      {
        id: 2001,
        creatorId: 1,
        title: 'Organic Chemistry Draft Video',
        slug: 'org-chem-draft-video',
        authorName: null,
        publisherName: null,
        shortDescription: 'Draft lecture on alkanes.',
        coverImageUrl: null,
        contentType: 'Video Lectures',
        language: 'English',
        pricePaise: 0,
        isFree: true,
        isFeatured: false,
        status: 'draft',
        visibility: 'public',
        deletedAt: null,
        viewsCount: 0,
        likesCount: 0,
        purchasesCount: 0,
        avgRatingHundredths: 0,
        reviewsCount: 0,
        readingTimeMins: 12,
        durationSeconds: 720,
        categoryId: 10,
        subjectId: 100,
        wizardStep: 3,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 2002,
        creatorId: 2,
        title: 'Other Creator Draft PDF',
        slug: 'other-creator-draft-pdf',
        authorName: null,
        publisherName: null,
        shortDescription: 'Must not leak to creator 1.',
        coverImageUrl: null,
        contentType: 'PDF Document',
        language: 'English',
        pricePaise: 0,
        isFree: true,
        isFeatured: false,
        status: 'draft',
        visibility: 'public',
        deletedAt: null,
        viewsCount: 0,
        likesCount: 0,
        purchasesCount: 0,
        avgRatingHundredths: 0,
        reviewsCount: 0,
        readingTimeMins: 5,
        durationSeconds: null,
        categoryId: 10,
        subjectId: 100,
        wizardStep: 2,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 2003,
        creatorId: 1,
        title: 'Pending Chemical Bonding Notes',
        slug: 'pending-chem-bonding',
        authorName: null,
        publisherName: null,
        shortDescription: 'Awaiting review.',
        coverImageUrl: null,
        contentType: 'Notes',
        language: 'English',
        pricePaise: 5000,
        isFree: false,
        isFeatured: false,
        status: 'changes_requested',
        rejectionReason: 'Please add diagrams.',
        visibility: 'public',
        deletedAt: null,
        viewsCount: 0,
        likesCount: 0,
        purchasesCount: 0,
        avgRatingHundredths: 0,
        reviewsCount: 0,
        readingTimeMins: 15,
        durationSeconds: null,
        categoryId: 10,
        subjectId: 100,
        createdAt: earlier,
        updatedAt: now,
      },
    ]);

    h.seed(MONGO_COLLECTIONS.creatorContentHistory, [
      {
        id: 1,
        creatorId: 1,
        contentId: 2003,
        action: 'submitted_for_review',
        contentTitle: 'Pending Chemical Bonding Notes',
        contentType: 'Notes',
        authorName: null,
        details: null,
        createdAt: earlier,
      },
      {
        id: 2,
        creatorId: 1,
        contentId: 2003,
        action: 'changes_requested',
        contentTitle: 'Pending Chemical Bonding Notes',
        contentType: 'Notes',
        authorName: null,
        details: { feedback: 'Please add diagrams.' },
        createdAt: now,
      },
      {
        id: 3,
        creatorId: 2,
        contentId: 2003,
        action: 'changes_requested',
        contentTitle: 'Cross Creator Leak Guard',
        contentType: 'Notes',
        authorName: null,
        details: { feedback: 'Should never appear' },
        createdAt: now,
      },
    ]);

    const drafts = await runCreatorDraftSmartSearchMongo(
      { creatorId: 1, typeGroup: 'videos', q: 'alkanes' },
      { db: h.db }
    );
    assert.equal(drafts.counts.all, 1);
    assert.equal(drafts.counts.videos, 1);
    assert.equal(drafts.items.length, 1);
    assert.equal(drafts.items[0].id, 2001);
    assert.equal(drafts.items[0].wizardStep, 3);

    const pending = await runCreatorPendingSmartSearchMongo(
      { creatorId: 1, statusFilter: 'changes_requested', pricing: 'paid' },
      { db: h.db }
    );
    assert.equal(pending.counts.all, 1);
    assert.equal(pending.counts.changesRequested, 1);
    assert.equal(pending.items[0].id, 2003);
    assert.equal(pending.items[0].rejectionReason, 'Please add diagrams.');

    const hist = await loadCreatorPendingHistoryMongo(1, [2003], { db: h.db });
    assert.equal(hist.length, 2);
    assert.equal(hist[0].action, 'changes_requested');
  });
});
