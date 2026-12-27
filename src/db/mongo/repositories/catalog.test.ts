import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import {
  MONGO_CATEGORY_DELETE_RULES,
  MONGO_COLLECTIONS,
  MONGO_INDEX_DEFINITIONS,
  MONGO_SUBJECT_DELETE_RULES,
  MONGO_VALIDATORS,
  MongoConfigError,
  applyMongoValidators,
  createCategoryMongo,
  createSubjectMongo,
  deleteCategoryWithCascadesMongo,
  deleteSubjectWithCascadesMongo,
  ensureMongoIndexes,
  getCatalogDbBackend,
  getCategoryBySlugOrIdMongo,
  getCreatorDetailMongo,
  getHomeCatalogMongo,
  getSubjectBySlugOrIdMongo,
  getTaxonomySlugMapMongo,
  isMongoCatalogUnavailableError,
  listCatalogContentsMongo,
  listCategoriesWithCountsMongo,
  listCreatorsDirectoryMongo,
  listSubjectsMongo,
} from '../index.ts';

type Doc = Record<string, any>;

/**
 * In-memory MongoDB mock harness for Sub-Phase C UNIT testing only.
 * Supports find/sort/projection/countDocuments/insertOne/deleteOne/deleteMany/updateMany
 * and a subset of aggregation stages ($match, $addFields, $sort, $limit, $lookup, $unwind, $group, $project).
 * Does NOT connect to MongoDB Atlas.
 */
function createMockCatalogMongoHarness(options?: { failOnDeleteCollection?: string }) {
  const store = new Map<string, Doc[]>();
  const uniqueIndexes: Record<string, string[]> = {
    [MONGO_COLLECTIONS.categories]: ['id', 'slug', 'name'],
    [MONGO_COLLECTIONS.subjects]: ['id', 'slug'],
    [MONGO_COLLECTIONS.contents]: ['id', 'slug'],
    [MONGO_COLLECTIONS.users]: ['id', 'uid', 'emailLower'],
    [MONGO_COLLECTIONS.creatorProfiles]: ['id', 'userId'],
  };

  let sessionStarts = 0;
  let sessionEnds = 0;
  let txCommits = 0;
  let txAborts = 0;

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

  function getField(doc: Doc, path: string): any {
    if (!path.includes('.')) return doc[path];
    const parts = path.split('.');
    let cur: any = doc;
    for (const p of parts) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[p];
    }
    return cur;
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
      if (key === '$or') {
        if (!(cond as Doc[]).some((sub) => matches(doc, sub))) return false;
        continue;
      }
      const val = getField(doc, key);
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        for (const [op, opVal] of Object.entries(cond as Doc)) {
          if (op === '$ne') {
            if (val === opVal) return false;
          } else if (op === '$in') {
            if (!(opVal as any[]).includes(val)) return false;
          } else if (op === '$lt') {
            if (val === null || val === undefined || compareValues(val, opVal) >= 0) return false;
          } else if (op === '$gt') {
            if (val === null || val === undefined || compareValues(val, opVal) <= 0) return false;
          }
        }
      } else if (cond === null) {
        if (val !== null && val !== undefined) return false;
      } else if (cond instanceof Date) {
        if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
      } else if (val !== cond) {
        return false;
      }
    }
    return true;
  }

  function projectDoc(doc: Doc, projection?: Doc): Doc {
    if (!projection) return clone(doc);
    const entries = Object.entries(projection);
    const includeEntries = entries.filter(([, v]) => v !== 0 && v !== false);
    if (includeEntries.length === 0) {
      const out = clone(doc);
      for (const [k, v] of entries) {
        if (v === 0 || v === false) delete out[k];
      }
      return out;
    }
    const out: Doc = {};
    for (const [k, spec] of includeEntries) {
      if (spec === 1 || spec === true) {
        out[k] = clone(doc[k]);
      } else if (typeof spec === 'string' && spec.startsWith('$')) {
        out[k] = clone(getField(doc, spec.slice(1)));
      } else if (spec && typeof spec === 'object' && '$arrayElemAt' in spec) {
        const [arrRef, idx] = spec.$arrayElemAt as [string, number];
        const parts = arrRef.slice(1).split('.');
        const arr = doc[parts[0]];
        if (Array.isArray(arr) && arr[idx] !== undefined) {
          out[k] = parts.length > 1 ? clone(arr[idx]?.[parts[1]] ?? null) : clone(arr[idx]);
        } else {
          out[k] = null;
        }
      }
    }
    return out;
  }

  function sortDocs(rows: Doc[], sortSpec: Doc): Doc[] {
    const keys = Object.entries(sortSpec);
    return [...rows].sort((a, b) => {
      for (const [k, dir] of keys) {
        const cmp = compareValues(getField(a, k), getField(b, k));
        if (cmp !== 0) return Number(dir) >= 0 ? cmp : -cmp;
      }
      return 0;
    });
  }

  function runPipeline(initialRows: Doc[], pipeline: Doc[]): Doc[] {
    let rows = initialRows.map(clone);
    for (const stage of pipeline) {
      if (stage.$match) {
        rows = rows.filter((r) => matches(r, stage.$match));
      } else if (stage.$addFields) {
        for (const r of rows) {
          for (const [k, expr] of Object.entries(stage.$addFields as Doc)) {
            if (expr && typeof expr === 'object' && '$ifNull' in expr) {
              const [firstRef, fallbackRef] = expr.$ifNull as [string, string];
              const fv = getField(r, firstRef.slice(1));
              r[k] = fv !== null && fv !== undefined ? clone(fv) : clone(getField(r, fallbackRef.slice(1)));
            }
          }
        }
      } else if (stage.$sort) {
        rows = sortDocs(rows, stage.$sort);
      } else if (typeof stage.$limit === 'number') {
        rows = rows.slice(0, stage.$limit);
      } else if (stage.$lookup) {
        const { from, localField, foreignField, as } = stage.$lookup as {
          from: string;
          localField: string;
          foreignField: string;
          as: string;
        };
        const foreignRows = getRows(from);
        for (const r of rows) {
          const lv = getField(r, localField);
          r[as] = foreignRows.filter((f) => getField(f, foreignField) === lv).map(clone);
        }
      } else if (stage.$unwind) {
        const field = String(stage.$unwind).replace(/^\$/, '');
        const expanded: Doc[] = [];
        for (const r of rows) {
          const arr = r[field];
          if (Array.isArray(arr) && arr.length > 0) {
            for (const item of arr) {
              expanded.push({ ...clone(r), [field]: clone(item) });
            }
          }
        }
        rows = expanded;
      } else if (stage.$group) {
        const idExpr = stage.$group._id;
        const idField = typeof idExpr === 'string' && idExpr.startsWith('$') ? idExpr.slice(1) : null;
        const buckets = new Map<any, Doc>();
        for (const r of rows) {
          const key = idField ? getField(r, idField) ?? null : idExpr;
          let b = buckets.get(key);
          if (!b) {
            b = { _id: key, total: 0 };
            buckets.set(key, b);
          }
          if (stage.$group.total?.$sum === 1) {
            b.total += 1;
          }
        }
        rows = Array.from(buckets.values());
      } else if (stage.$project) {
        rows = rows.map((r) => projectDoc(r, stage.$project));
      }
    }
    return rows;
  }

  function assertUnique(name: string, doc: Doc) {
    const fields = uniqueIndexes[name] || [];
    const rows = getRows(name);
    for (const f of fields) {
      if (doc[f] === null || doc[f] === undefined) continue;
      if (rows.some((r) => r[f] === doc[f])) {
        throw Object.assign(new Error(`E11000 duplicate key on ${name}.${f}`), { code: 11000 });
      }
    }
  }

  function snapshotStore(): Map<string, Doc[]> {
    const snap = new Map<string, Doc[]>();
    for (const [k, v] of store.entries()) {
      snap.set(k, v.map(clone));
    }
    return snap;
  }

  function restoreStore(snap: Map<string, Doc[]>) {
    store.clear();
    for (const [k, v] of snap.entries()) {
      store.set(k, v);
    }
  }

  function makeCollection(name: string) {
    return {
      async findOne(filter: Doc = {}, opts?: { projection?: Doc }) {
        const found = getRows(name).find((r) => matches(r, filter));
        return found ? projectDoc(found, opts?.projection) : null;
      },
      find(filter: Doc = {}, opts?: { projection?: Doc }) {
        let current = getRows(name).filter((r) => matches(r, filter)).map(clone);
        let proj = opts?.projection;
        return {
          sort(spec: Doc) {
            current = sortDocs(current, spec);
            return this;
          },
          limit(n: number) {
            current = current.slice(0, n);
            return this;
          },
          project(p: Doc) {
            proj = p;
            return this;
          },
          async toArray() {
            return proj ? current.map((d) => projectDoc(d, proj)) : current;
          },
        };
      },
      async countDocuments(filter: Doc = {}) {
        return getRows(name).filter((r) => matches(r, filter)).length;
      },
      aggregate(pipeline: Doc[]) {
        return {
          async toArray() {
            return runPipeline(getRows(name), pipeline);
          },
        };
      },
      async insertOne(doc: Doc) {
        assertUnique(name, doc);
        getRows(name).push(clone(doc));
        return { acknowledged: true, insertedId: doc.id };
      },
      async findOneAndUpdate(filter: Doc, update: Doc, opts?: { upsert?: boolean; returnDocument?: 'after' | 'before' }) {
        const rows = getRows(name);
        let doc = rows.find((r) => matches(r, filter));
        if (!doc && opts?.upsert) {
          doc = { ...clone(filter) };
          if (update.$setOnInsert) Object.assign(doc, clone(update.$setOnInsert));
          rows.push(doc);
        }
        if (!doc) return null;
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc as Doc)) {
            doc[k] = Number(doc[k] ?? 0) + Number(v);
          }
        }
        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set as Doc)) {
            doc[k] = clone(v);
          }
        }
        return clone(doc);
      },
      async updateMany(filter: Doc, update: Doc) {
        let modifiedCount = 0;
        for (const r of getRows(name)) {
          if (matches(r, filter)) {
            if (update.$set) {
              for (const [k, v] of Object.entries(update.$set as Doc)) {
                r[k] = clone(v);
              }
            }
            modifiedCount += 1;
          }
        }
        return { matchedCount: modifiedCount, modifiedCount };
      },
      async deleteOne(filter: Doc) {
        if (options?.failOnDeleteCollection === name) {
          throw new Error(`Simulated failure deleting from ${name}`);
        }
        const rows = getRows(name);
        const idx = rows.findIndex((r) => matches(r, filter));
        if (idx === -1) return { deletedCount: 0 };
        rows.splice(idx, 1);
        return { deletedCount: 1 };
      },
      async deleteMany(filter: Doc) {
        if (options?.failOnDeleteCollection === name) {
          throw new Error(`Simulated failure deleting from ${name}`);
        }
        const rows = getRows(name);
        const kept = rows.filter((r) => !matches(r, filter));
        const deletedCount = rows.length - kept.length;
        store.set(name, kept);
        return { deletedCount };
      },
    };
  }

  const db = {
    collection: (name: string) => makeCollection(name),
  } as unknown as Db;

  const client = {
    startSession(): ClientSession {
      sessionStarts += 1;
      const sessionObj = {
        async withTransaction(fn: () => Promise<unknown>) {
          const snap = snapshotStore();
          try {
            const res = await fn();
            txCommits += 1;
            return res;
          } catch (err) {
            restoreStore(snap);
            txAborts += 1;
            throw err;
          }
        },
        async endSession() {
          sessionEnds += 1;
        },
      };
      return sessionObj as unknown as ClientSession;
    },
  } as unknown as MongoClient;

  return {
    db,
    client,
    store,
    getRows,
    seed(name: string, docs: Doc[]) {
      const target = getRows(name);
      for (const d of docs) target.push(clone(d));
    },
    stats: () => ({ sessionStarts, sessionEnds, txCommits, txAborts }),
  };
}

function seedBaselineCatalog(h: ReturnType<typeof createMockCatalogMongoHarness>) {
  h.seed(MONGO_COLLECTIONS.categories, [
    { id: 1, name: 'Science', slug: 'science', description: 'Physics & Bio', displayOrder: 2, isFeatured: true, createdAt: new Date('2025-01-01T00:00:00Z') },
    { id: 2, name: 'Mathematics', slug: 'mathematics', description: 'Pure & Applied', displayOrder: 1, isFeatured: true, createdAt: new Date('2025-01-02T00:00:00Z') },
    { id: 3, name: 'Literature', slug: 'literature', description: 'Poems & Stories', displayOrder: 3, isFeatured: false, createdAt: new Date('2025-01-03T00:00:00Z') },
  ]);

  h.seed(MONGO_COLLECTIONS.subjects, [
    { id: 10, categoryId: 1, name: 'Other', slug: 'science-other', description: null, createdAt: new Date('2025-01-01T00:00:00Z') },
    { id: 11, categoryId: 1, name: 'Physics', slug: 'physics', description: null, createdAt: new Date('2025-01-01T00:00:00Z') },
    { id: 12, categoryId: 1, name: 'Chemistry', slug: 'chemistry', description: null, createdAt: new Date('2025-01-01T00:00:00Z') },
    { id: 20, categoryId: 2, name: 'Calculus', slug: 'calculus', description: null, createdAt: new Date('2025-01-01T00:00:00Z') },
  ]);

  h.seed(MONGO_COLLECTIONS.users, [
    { id: 101, uid: 'u-101', publicUid: '1000000101', email: 'alice@example.com', emailLower: 'alice@example.com', name: 'Dr. Alice', role: 'creator', status: 'active', avatarUrl: 'https://cdn.example/a.png', bio: 'Physics prof', createdAt: new Date('2025-01-01T00:00:00Z') },
    { id: 102, uid: 'u-102', publicUid: '1000000102', email: 'bob@example.com', emailLower: 'bob@example.com', name: 'Prof. Bob', role: 'creator', status: 'active', avatarUrl: null, bio: 'Math author', createdAt: new Date('2025-01-02T00:00:00Z') },
    { id: 103, uid: 'u-103', publicUid: '1000000103', email: 'carol@example.com', emailLower: 'carol@example.com', name: 'Carol', role: 'creator', status: 'suspended', avatarUrl: null, bio: 'Suspended', createdAt: new Date('2025-01-03T00:00:00Z') },
    { id: 104, uid: 'u-104', publicUid: '1000000104', email: 'dave@example.com', emailLower: 'dave@example.com', name: 'Dave Reader', role: 'user', status: 'active', avatarUrl: null, bio: null, createdAt: new Date('2025-01-04T00:00:00Z') },
  ]);

  h.seed(MONGO_COLLECTIONS.creatorProfiles, [
    { id: 1, userId: 101, displayName: 'Alice Academy', tagline: 'Learn Physics', expertise: 'Physics', verified: true, followerCount: 50, totalSales: 10 },
    { id: 2, userId: 102, displayName: 'Bob Math', tagline: 'Calculus made simple', expertise: 'Math', verified: false, followerCount: 80, totalSales: 25 },
    { id: 3, userId: 103, displayName: 'Carol Hidden', tagline: 'Hidden', expertise: 'Bio', verified: false, followerCount: 999, totalSales: 999 },
  ]);

  const base = {
    publisherName: null,
    coverImageUrl: null,
    purchasesCount: 0,
    reviewsCount: 2,
    readingTimeMins: 12,
    classLevel: null,
    chapter: null,
    topic: null,
    chapterOrder: null,
    durationSeconds: null,
    studyLabel: null,
    deletedAt: null,
  };

  h.seed(MONGO_COLLECTIONS.contents, [
    { ...base, id: 1001, creatorId: 101, categoryId: 1, subjectId: 11, title: 'Quantum Notes', slug: 'quantum-notes', authorName: 'A. Physicist', shortDescription: 'Intro quantum', contentType: 'Notes', language: 'English', pricePaise: 0, isFree: true, status: 'approved', visibility: 'public', isFeatured: true, viewsCount: 500, likesCount: 40, avgRatingHundredths: 480, publishedAt: new Date('2025-05-01T10:00:00Z'), createdAt: new Date('2025-04-30T10:00:00Z') },
    { ...base, id: 1002, creatorId: 101, categoryId: 1, subjectId: 12, title: 'Organic Guide', slug: 'organic-guide', authorName: null, shortDescription: 'Organic chem', contentType: 'PDF / Documents', language: 'Hindi', pricePaise: 9900, isFree: false, status: 'approved', visibility: 'public', isFeatured: false, viewsCount: 300, likesCount: 20, avgRatingHundredths: 450, publishedAt: new Date('2025-05-03T10:00:00Z'), createdAt: new Date('2025-05-02T10:00:00Z') },
    { ...base, id: 1003, creatorId: 102, categoryId: 2, subjectId: 20, title: 'Integral Calculus Video', slug: 'integral-calculus', authorName: 'Bob M', shortDescription: 'Video series', contentType: 'YouTube Video', language: 'English', pricePaise: 19900, isFree: false, status: 'approved', visibility: 'public', isFeatured: false, viewsCount: 900, likesCount: 90, avgRatingHundredths: 495, publishedAt: new Date('2025-05-02T10:00:00Z'), createdAt: new Date('2025-05-01T10:00:00Z') },
    { ...base, id: 1004, creatorId: 101, categoryId: 3, subjectId: null, title: 'Morning Poem', slug: 'morning-poem', authorName: null, shortDescription: 'A poem', contentType: 'Poem', language: 'English', pricePaise: 0, isFree: true, status: 'approved', visibility: 'members', isFeatured: false, viewsCount: 150, likesCount: 10, avgRatingHundredths: 400, publishedAt: new Date('2025-05-04T10:00:00Z'), createdAt: new Date('2025-05-04T09:00:00Z') },
    { ...base, id: 1005, creatorId: 102, categoryId: 3, subjectId: null, title: 'Campus Story', slug: 'campus-story', authorName: null, shortDescription: 'Short story', contentType: 'Stories', language: 'English', pricePaise: 4900, isFree: false, status: 'approved', visibility: 'public', isFeatured: false, viewsCount: 50, likesCount: 5, avgRatingHundredths: 350, publishedAt: null, createdAt: new Date('2025-05-05T10:00:00Z') },
    // Hidden / non-public records
    { ...base, id: 1006, creatorId: 101, categoryId: 1, subjectId: 11, title: 'Secret Draft', slug: 'secret-draft', authorName: null, shortDescription: 'Draft', contentType: 'Notes', language: 'English', pricePaise: 0, isFree: true, status: 'draft', visibility: 'public', isFeatured: true, viewsCount: 9999, likesCount: 999, avgRatingHundredths: 500, publishedAt: new Date('2025-05-10T10:00:00Z'), createdAt: new Date('2025-05-10T10:00:00Z') },
    { ...base, id: 1007, creatorId: 101, categoryId: 1, subjectId: 11, title: 'Private Note', slug: 'private-note', authorName: null, shortDescription: 'Private', contentType: 'Notes', language: 'English', pricePaise: 0, isFree: true, status: 'approved', visibility: 'private', isFeatured: false, viewsCount: 10, likesCount: 1, avgRatingHundredths: 100, publishedAt: new Date('2025-05-09T10:00:00Z'), createdAt: new Date('2025-05-09T10:00:00Z') },
    { ...base, id: 1008, creatorId: 101, categoryId: 1, subjectId: 11, title: 'Deleted Note', slug: 'deleted-note', authorName: null, shortDescription: 'Deleted', contentType: 'Notes', language: 'English', pricePaise: 0, isFree: true, status: 'approved', visibility: 'public', isFeatured: false, viewsCount: 10, likesCount: 1, avgRatingHundredths: 100, deletedAt: new Date('2025-05-08T10:00:00Z'), publishedAt: new Date('2025-05-08T10:00:00Z'), createdAt: new Date('2025-05-08T10:00:00Z') },
    { ...base, id: 1009, creatorId: 101, categoryId: 1, subjectId: 11, title: 'Pending Review', slug: 'pending-review', authorName: null, shortDescription: 'Pending', contentType: 'Notes', language: 'English', pricePaise: 0, isFree: true, status: 'pending', visibility: 'public', isFeatured: false, viewsCount: 10, likesCount: 1, avgRatingHundredths: 100, publishedAt: null, createdAt: new Date('2025-05-07T10:00:00Z') },
  ]);
}

describe('STEP 3 Sub-Phase C — Catalog MongoDB Unit Tests (MOCKED, NOT LIVE ATLAS)', () => {
  it('DB_CATALOG_BACKEND enforces MongoDB-only resolution and rejects missing/postgres/invalid values', () => {
    assert.throws(() => getCatalogDbBackend({}));
    assert.equal(getCatalogDbBackend({ DB_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getCatalogDbBackend({ DB_BACKEND: 'mongodb', DB_CATALOG_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getCatalogDbBackend({ DB_BACKEND: 'mongodb', DB_CATALOG_BACKEND: 'mongo' }), 'mongodb');
    assert.throws(() => getCatalogDbBackend({ DB_BACKEND: 'mongodb', DB_CATALOG_BACKEND: 'postgres' }));
    assert.throws(() => getCatalogDbBackend({ DB_BACKEND: 'mongodb', DB_CATALOG_BACKEND: 'invalid' }));
  });

  it('lists categories ordered by displayOrder, groups subjects with Other last, and computes public counts', async () => {
    const h = createMockCatalogMongoHarness();
    seedBaselineCatalog(h);

    const result = await listCategoriesWithCountsMongo({ db: h.db, client: h.client });
    assert.deepEqual(
      result.categories.map((c) => c.slug),
      ['mathematics', 'science', 'literature']
    );
    const science = result.categories.find((c) => c.slug === 'science')!;
    assert.equal(science.contentCount, 2); // 1001 & 1002 only (excludes draft/private/deleted/pending)
    assert.deepEqual(
      science.subjects.map((s) => s.name),
      ['Physics', 'Chemistry', 'Other']
    );
    const lit = result.categories.find((c) => c.slug === 'literature')!;
    assert.equal(lit.contentCount, 1); // 1005 only (1004 is members-only)
  });

  it('looks up categories and subjects by slug or numeric ID and enforces duplicate rejection', async () => {
    const h = createMockCatalogMongoHarness();
    seedBaselineCatalog(h);

    const catBySlug = await getCategoryBySlugOrIdMongo('science', { db: h.db });
    const catById = await getCategoryBySlugOrIdMongo(1, { db: h.db });
    assert.equal(catBySlug?.id, 1);
    assert.equal(catById?.slug, 'science');
    assert.equal('_id' in catBySlug!, false);

    const subjBySlug = await getSubjectBySlugOrIdMongo('physics', { db: h.db });
    assert.equal(subjBySlug?.categoryId, 1);

    const subjList = await listSubjectsMongo(1, { db: h.db });
    assert.deepEqual(subjList.map((s) => s.name), ['Physics', 'Chemistry', 'Other']);

    const slugMap = await getTaxonomySlugMapMongo({ db: h.db });
    assert.equal(slugMap.categoryIdBySlug.get('mathematics'), 2);
    assert.equal(slugMap.subjectIdBySlug.get('calculus'), 20);

    await assert.rejects(
      () => createCategoryMongo({ name: 'New Sci', slug: 'science' }, { db: h.db }),
      (err: any) => err.httpStatus === 409
    );
    await assert.rejects(
      () => createSubjectMongo({ categoryId: 999, name: 'Missing', slug: 'missing' }, { db: h.db }),
      (err: any) => err.httpStatus === 404
    );
    await assert.rejects(
      () => createSubjectMongo({ categoryId: 1, name: 'Dup Phys', slug: 'physics' }, { db: h.db }),
      (err: any) => err.httpStatus === 409
    );
  });

  it('builds homepage catalog payload with trending order, DTO formatting, and safe commission default', async () => {
    const h = createMockCatalogMongoHarness();
    seedBaselineCatalog(h);

    const home = await getHomeCatalogMongo({ db: h.db });
    assert.equal(home.settings.default_commission_rate, '10');
    assert.equal(home.stats.defaultCommissionRate, 10);
    assert.equal(home.stats.publishedWorks, 4); // 1001, 1002, 1003, 1005
    assert.equal(home.stats.activeCreators, 3);
    assert.equal(home.stats.registeredMembers, 4);
    assert.equal(home.trending.length, 4);
    assert.equal(home.trending[0].id, 1001); // isFeatured: true comes first
    assert.equal(home.trending[0].creatorName, 'A. Physicist'); // authorName takes precedence
    assert.equal(home.trending[0].priceInr, '0.00');
    assert.equal(home.trending[0].avgRating, '4.80');
    assert.equal(home.trending[1].id, 1003); // next highest viewsCount (900)
    assert.equal(home.trending[2].creatorName, 'Dr. Alice'); // falls back to user name
  });

  it('filters catalog contents by category, subject, contentType aliases, language, and pricing', async () => {
    const h = createMockCatalogMongoHarness();
    seedBaselineCatalog(h);

    const missingCat = await listCatalogContentsMongo({ category: 'does-not-exist' }, { db: h.db });
    assert.equal(missingCat.total, 0);
    assert.deepEqual(missingCat.items, []);

    const byCatSubj = await listCatalogContentsMongo({ category: 'science', subject: 'physics' }, { db: h.db });
    assert.deepEqual(byCatSubj.items.map((i) => i.id), [1001]);

    const videos = await listCatalogContentsMongo({ contentType: 'Video Lectures' }, { db: h.db });
    assert.deepEqual(videos.items.map((i) => i.id), [1003]);

    const poemsAndStoriesGuest = await listCatalogContentsMongo({ contentType: 'PoemsAndStories' }, { db: h.db });
    assert.deepEqual(poemsAndStoriesGuest.items.map((i) => i.id), [1005]);

    const poemsAndStoriesAuth = await listCatalogContentsMongo(
      { contentType: 'PoemsAndStories', isAuthenticated: true },
      { db: h.db }
    );
    assert.deepEqual(poemsAndStoriesAuth.items.map((i) => i.id), [1005, 1004]);

    const studyMats = await listCatalogContentsMongo({ contentType: 'StudyMaterials' }, { db: h.db });
    assert.deepEqual(studyMats.items.map((i) => i.id).sort(), [1001, 1002]);

    const hindi = await listCatalogContentsMongo({ language: 'Hindi' }, { db: h.db });
    assert.deepEqual(hindi.items.map((i) => i.id), [1002]);

    const freeOnly = await listCatalogContentsMongo({ pricing: 'free', isAuthenticated: true }, { db: h.db });
    assert.deepEqual(freeOnly.items.map((i) => i.id).sort(), [1001, 1004]);

    const paidOnly = await listCatalogContentsMongo({ pricing: 'paid' }, { db: h.db });
    assert.deepEqual(paidOnly.items.map((i) => i.id).sort(), [1002, 1003, 1005]);
  });

  it('supports all 5 sort modes and keyset cursor pagination without overlap', async () => {
    const h = createMockCatalogMongoHarness();
    seedBaselineCatalog(h);

    const popular = await listCatalogContentsMongo({ sort: 'popular', limit: 2 }, { db: h.db });
    assert.deepEqual(popular.items.map((i) => i.id), [1003, 1001]);
    assert.equal(popular.hasMore, true);
    assert.equal(popular.total, 4);
    assert.ok(popular.nextCursor);

    const popularCursor = JSON.parse(Buffer.from(popular.nextCursor!, 'base64url').toString('utf8'));
    const popularPage2 = await listCatalogContentsMongo(
      { sort: 'popular', limit: 2, cursor: popularCursor, includeTotal: false },
      { db: h.db }
    );
    assert.deepEqual(popularPage2.items.map((i) => i.id), [1002, 1005]);
    assert.equal(popularPage2.hasMore, false);
    assert.equal(popularPage2.total, null);

    const rated = await listCatalogContentsMongo({ sort: 'highest_rated', limit: 10 }, { db: h.db });
    assert.deepEqual(rated.items.map((i) => i.id), [1003, 1001, 1002, 1005]);

    const priceAsc = await listCatalogContentsMongo({ sort: 'price_asc', limit: 10 }, { db: h.db });
    assert.deepEqual(priceAsc.items.map((i) => i.id), [1001, 1005, 1002, 1003]);
    assert.deepEqual(priceAsc.items.map((i) => i.priceInr), ['0.00', '49.00', '99.00', '199.00']);

    const priceDesc = await listCatalogContentsMongo({ sort: 'price_desc', limit: 10 }, { db: h.db });
    assert.deepEqual(priceDesc.items.map((i) => i.id), [1003, 1002, 1005, 1001]);

    const latestPage1 = await listCatalogContentsMongo({ sort: 'latest', limit: 2 }, { db: h.db });
    assert.deepEqual(latestPage1.items.map((i) => i.id), [1005, 1002]);
    const latestCursor = JSON.parse(Buffer.from(latestPage1.nextCursor!, 'base64url').toString('utf8'));
    const latestPage2 = await listCatalogContentsMongo(
      { sort: 'latest', limit: 2, cursor: latestCursor },
      { db: h.db }
    );
    assert.deepEqual(latestPage2.items.map((i) => i.id), [1003, 1001]);
  });

  it('lists active creators directory and creator detail preserving publicUid and visibility', async () => {
    const h = createMockCatalogMongoHarness();
    seedBaselineCatalog(h);

    const dir = await listCreatorsDirectoryMongo({ db: h.db });
    assert.deepEqual(dir.map((c) => c.id), [102, 101]); // suspended 103 excluded; 102 has more followers
    assert.equal(dir[0].publishedCount, 2); // 1003 & 1005
    assert.equal(dir[1].publishedCount, 2); // 1001 & 1002

    const guestDetail = await getCreatorDetailMongo(101, false, { db: h.db });
    assert.equal(guestDetail?.creator.publicUid, '1000000101');
    assert.equal(guestDetail?.creator.displayName, 'Alice Academy');
    assert.deepEqual(guestDetail?.works.map((w) => w.id), [1002, 1001]); // excludes members 1004 & private/draft/deleted

    const authDetail = await getCreatorDetailMongo(101, true, { db: h.db });
    assert.deepEqual(authDetail?.works.map((w) => w.id), [1004, 1002, 1001]); // includes members 1004, excludes private/draft/deleted

    const regularUser = await getCreatorDetailMongo(104, false, { db: h.db });
    assert.equal(regularUser?.creator.displayName, null);
    assert.deepEqual(regularUser?.works, []);

    const missing = await getCreatorDetailMongo(9999, false, { db: h.db });
    assert.equal(missing, null);
  });

  it('executes transactional category and subject delete cascades and rolls back on failure', async () => {
    const h = createMockCatalogMongoHarness();
    seedBaselineCatalog(h);

    const resCat = await deleteCategoryWithCascadesMongo(1, { db: h.db, client: h.client });
    assert.deepEqual(resCat, { deleted: true, categoryId: 1 });
    assert.equal(h.getRows(MONGO_COLLECTIONS.categories).some((c) => c.id === 1), false);
    assert.equal(h.getRows(MONGO_COLLECTIONS.subjects).filter((s) => s.categoryId === 1).length, 0);
    assert.equal(h.getRows(MONGO_COLLECTIONS.subjects).filter((s) => s.categoryId === 2).length, 1);
    assert.equal(h.getRows(MONGO_COLLECTIONS.contents).find((c) => c.id === 1001)?.categoryId, null);
    assert.equal(h.getRows(MONGO_COLLECTIONS.contents).find((c) => c.id === 1003)?.categoryId, 2);

    const resSubj = await deleteSubjectWithCascadesMongo(20, { db: h.db, client: h.client });
    assert.deepEqual(resSubj, { deleted: true, subjectId: 20 });
    assert.equal(h.getRows(MONGO_COLLECTIONS.subjects).some((s) => s.id === 20), false);
    assert.equal(h.getRows(MONGO_COLLECTIONS.contents).find((c) => c.id === 1003)?.subjectId, null);
    assert.equal(h.stats().txCommits, 2);
    assert.equal(h.stats().sessionEnds, 2);

    // Rollback check
    const failing = createMockCatalogMongoHarness({ failOnDeleteCollection: MONGO_COLLECTIONS.categories });
    seedBaselineCatalog(failing);
    await assert.rejects(() => deleteCategoryWithCascadesMongo(1, { db: failing.db, client: failing.client }));
    assert.equal(failing.getRows(MONGO_COLLECTIONS.subjects).filter((s) => s.categoryId === 1).length, 3);
    assert.equal(failing.getRows(MONGO_COLLECTIONS.contents).find((c) => c.id === 1001)?.categoryId, 1);
    assert.equal(failing.stats().txAborts, 1);
    assert.equal(failing.stats().sessionEnds, 1);

    await assert.rejects(
      () => deleteCategoryWithCascadesMongo(999, { db: h.db, client: h.client }),
      (err: any) => err.httpStatus === 404
    );
    await assert.rejects(
      () => deleteSubjectWithCascadesMongo(999, { db: h.db, client: h.client }),
      (err: any) => err.httpStatus === 404
    );
  });

  it('guards against invalid IDs and NoSQL operator injection and detects Mongo outages', async () => {
    const h = createMockCatalogMongoHarness();
    await assert.rejects(() => getCreatorDetailMongo(-1, false, { db: h.db }));
    await assert.rejects(() => getCreatorDetailMongo(Number.NaN, false, { db: h.db }));
    await assert.rejects(() =>
      listCatalogContentsMongo({ category: { $ne: '' } as unknown as string }, { db: h.db })
    );
    await assert.rejects(() =>
      getCategoryBySlugOrIdMongo({ $gt: '' } as unknown as string, { db: h.db })
    );

    assert.equal(isMongoCatalogUnavailableError(new MongoConfigError('NOT_CONFIGURED', 'missing')), true);
    assert.equal(isMongoCatalogUnavailableError(new MongoConfigError('DUPLICATE_KEY', 'dup')), false);
    assert.equal(isMongoCatalogUnavailableError(Object.assign(new Error('not found'), { httpStatus: 404 })), false);
  });

  it('declares Sub-Phase C cascade rules, 3 new indexes, and 2 new validators in dry-run mode', async () => {
    assert.equal(MONGO_CATEGORY_DELETE_RULES.length, 2);
    assert.equal(MONGO_SUBJECT_DELETE_RULES.length, 1);

    const idxNames = new Set(MONGO_INDEX_DEFINITIONS.map((i) => i.name));
    assert.equal(idxNames.has('idx_contents_feed_subj_latest'), true);
    assert.equal(idxNames.has('idx_contents_creator_public'), true);
    assert.equal(idxNames.has('idx_creator_profiles_directory'), true);

    const valCols = new Set(MONGO_VALIDATORS.map((v) => v.collection));
    assert.equal(valCols.has(MONGO_COLLECTIONS.categories), true);
    assert.equal(valCols.has(MONGO_COLLECTIONS.subjects), true);
    assert.equal(MONGO_VALIDATORS.length >= 11, true);

    const dryIdx = await ensureMongoIndexes({} as Db, {
      onlyCollections: [MONGO_COLLECTIONS.contents, MONGO_COLLECTIONS.creatorProfiles],
    });
    assert.equal(dryIdx.dryRun, true);
    assert.ok(dryIdx.created.includes('contents.idx_contents_feed_subj_latest'));
    assert.ok(dryIdx.created.includes('contents.idx_contents_creator_public'));
    assert.ok(dryIdx.created.includes('creator_profiles.idx_creator_profiles_directory'));

    const dryVal = await applyMongoValidators({} as Db, {
      onlyCollections: [MONGO_COLLECTIONS.categories, MONGO_COLLECTIONS.subjects],
    });
    assert.equal(dryVal.dryRun, true);
    assert.deepEqual(dryVal.applied, ['categories', 'subjects']);
  });
});
