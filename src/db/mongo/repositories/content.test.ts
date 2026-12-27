import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import {
  MONGO_COLLECTIONS,
  MONGO_CONTENT_FILE_DELETE_RULES,
  MONGO_INDEX_DEFINITIONS,
  MONGO_VALIDATORS,
  MongoConfigError,
  applyMongoValidators,
  buildCopyrightDeclarationMap,
  checkContentFinancialProtectionMongo,
  countOtherContentFileLocalRefsMongo,
  countOtherContentFileS3RefsMongo,
  createContentMongo,
  deleteContentFileRecordMongo,
  duplicateContentMongo,
  ensureMongoIndexes,
  findContentByClientPublishKeyMongo,
  findContentFileByExternalUrlMongo,
  findContentFileBySha256Mongo,
  findContentFileByStorageKeyMongo,
  findExpiredDeletedContentsMongo,
  getActiveDraftForCreatorMongo,
  getAdminContentDetailsMongo,
  getContentBundleForEditMongo,
  getContentByIdMongo,
  getContentCoverMetaMongo,
  getContentDbBackend,
  getContentFileByIdMongo,
  getPublicContentDetailMetaMongo,
  insertContentFileMongo,
  isMongoContentUnavailableError,
  listAdminContentsMongo,
  listContentFilesMongo,
  moderateContentAdminMongo,
  moveContentToDraftMongo,
  permanentlyDeleteContentMongo,
  publishOrSubmitContentMongo,
  recoverContentMongo,
  softDeleteContentMongo,
  updateContentCoverUrlMongo,
  updateContentMongo,
  updateContentSettingsMongo,
  upsertCopyrightDeclarationsMongo,
} from '../index.ts';

type Doc = Record<string, any>;

/**
 * In-memory MongoDB mock harness for Sub-Phase D UNIT testing only.
 * Supports find/sort/limit/projection/countDocuments/insertOne/updateOne/updateMany/
 * findOneAndUpdate/deleteOne/deleteMany, basic $lookup/$unwind/$match/$sort/$project
 * aggregation pipelines, unique indexes, and snapshot-based transaction rollback.
 * Does NOT connect to MongoDB Atlas.
 */
function createMockContentMongoHarness(options?: { failOnDeleteCollection?: string }) {
  const store = new Map<string, Doc[]>();
  const uniqueIndexes: Record<string, string[]> = {
    [MONGO_COLLECTIONS.contents]: ['id', 'slug'],
    [MONGO_COLLECTIONS.contentFiles]: ['id'],
    [MONGO_COLLECTIONS.contentTags]: ['id'],
    [MONGO_COLLECTIONS.copyrightDeclarations]: ['id'],
    [MONGO_COLLECTIONS.categories]: ['id', 'slug'],
    [MONGO_COLLECTIONS.subjects]: ['id', 'slug'],
    [MONGO_COLLECTIONS.users]: ['id', 'uid', 'emailLower'],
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
            if (opVal === null) {
              if (val === null || val === undefined) return false;
            } else if (val === opVal) {
              return false;
            }
          } else if (op === '$in') {
            if (!(opVal as any[]).includes(val)) return false;
          } else if (op === '$lte') {
            if (val === null || val === undefined || compareValues(val, opVal) > 0) return false;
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
      async updateOne(filter: Doc, update: Doc) {
        const doc = getRows(name).find((r) => matches(r, filter));
        if (!doc) return { matchedCount: 0, modifiedCount: 0 };
        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set as Doc)) {
            doc[k] = clone(v);
          }
        }
        return { matchedCount: 1, modifiedCount: 1 };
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

function seedBaseline(h: ReturnType<typeof createMockContentMongoHarness>) {
  h.seed(MONGO_COLLECTIONS.categories, [
    { id: 1, name: 'Physics', slug: 'physics' },
  ]);
  h.seed(MONGO_COLLECTIONS.subjects, [
    { id: 10, categoryId: 1, name: 'Mechanics', slug: 'mechanics' },
  ]);
  h.seed(MONGO_COLLECTIONS.users, [
    { id: 1, uid: 'u-1', email: 'creator@example.com', emailLower: 'creator@example.com', name: 'Dr. Creator', role: 'creator', status: 'active', avatarUrl: null, bio: 'Author' },
    { id: 2, uid: 'u-2', email: 'admin@example.com', emailLower: 'admin@example.com', name: 'Site Admin', role: 'admin', status: 'active', avatarUrl: null, bio: 'Admin' },
  ]);
  h.seed(MONGO_COLLECTIONS.creatorProfiles, [
    { id: 1, userId: 1, displayName: 'Creator Studio', tagline: 'Study notes', expertise: 'Physics', verified: true, followerCount: 12, totalSales: 5 },
  ]);
}

function makeCreateInput(overrides: Partial<Parameters<typeof createContentMongo>[0]> = {}) {
  return {
    creatorId: 1,
    creatorName: 'Dr. Creator',
    title: 'Newton Laws Notes',
    slug: 'newton-laws-notes',
    authorName: 'Dr. Creator',
    publisherName: 'ScholarPress',
    shortDescription: 'Complete chapter notes on Newton laws of motion.',
    detailedDescriptionHtml: '<p>Detailed explanations and solved problems.</p>',
    bodyHtml: '<p>First, second, and third laws of motion explained clearly.</p>',
    previewHtml: '<p>First law preview</p>',
    coverImageUrl: null,
    categoryId: 1,
    subjectId: 10,
    language: 'English',
    contentType: 'Educational Notes',
    classLevel: 'Class 11',
    chapter: 'Laws of Motion',
    topic: 'Inertia',
    chapterOrder: 1,
    durationSeconds: null,
    studyLabel: 'Exam Prep',
    priceInr: '99.50',
    isFree: false,
    visibility: 'public' as const,
    allowDownload: true,
    allowComments: true,
    allowReviews: true,
    wizardStep: 4,
    wizardMeta: null,
    clientPublishKey: 'pub-key-1',
    status: 'draft' as const,
    ownershipConfirmed: true,
    readingTimeMins: 8,
    publishedAt: null,
    tags: ['Physics', 'Motion', 'physics'],
    externalVideo: { url: 'https://www.youtube.com/embed/abc123', title: 'Motion Lecture' },
    links: [{ url: 'https://example.com/syllabus', title: 'Syllabus' }],
    writeCopyrightDeclarations: true,
    ...overrides,
  };
}

describe('STEP 3 Sub-Phase D — Content Management MongoDB Unit Tests (MOCKED, NOT LIVE ATLAS)', () => {
  it('DB_CONTENT_BACKEND enforces MongoDB-only resolution and rejects missing/postgres/invalid values', () => {
    assert.throws(() => getContentDbBackend({}));
    assert.equal(getContentDbBackend({ DB_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getContentDbBackend({ DB_BACKEND: 'mongodb', DB_CONTENT_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getContentDbBackend({ DB_BACKEND: 'mongodb', DB_CONTENT_BACKEND: 'mongo' }), 'mongodb');
    assert.throws(() => getContentDbBackend({ DB_BACKEND: 'mongodb', DB_CONTENT_BACKEND: 'postgres' }));
    assert.throws(() => getContentDbBackend({ DB_BACKEND: 'mongodb', DB_CONTENT_BACKEND: 'bogus' }));
  });

  it('creates content with tags, external video, links, copyright declarations, notifications, and history', async () => {
    const h = createMockContentMongoHarness();
    seedBaseline(h);

    const created = await createContentMongo(
      makeCreateInput({ status: 'pending' }),
      { db: h.db, client: h.client }
    );
    assert.equal(created.id, 1);
    assert.equal(created.priceInr, '99.50');
    assert.equal(created.status, 'pending');
    assert.equal(created.avgRating, '0.00');
    assert.equal('_id' in created, false);

    // Deduped lowercase tags
    const tags = h.getRows(MONGO_COLLECTIONS.contentTags).map((t) => t.tag);
    assert.deepEqual(tags, ['physics', 'motion']);

    // External video + reference link stored in content_files
    const files = await listContentFilesMongo(created.id, { db: h.db });
    assert.equal(files.length, 2);
    assert.equal(files[0].fileType, 'video');
    assert.equal(files[1].fileType, 'link');

    // Copyright declarations populated (4 required types)
    const decls = h.getRows(MONGO_COLLECTIONS.copyrightDeclarations);
    assert.equal(decls.length, 4);
    assert.ok(decls.every((d) => d.accepted === true));

    // Admin notification + creator history
    const notifs = h.getRows(MONGO_COLLECTIONS.notifications);
    assert.equal(notifs.length, 1);
    assert.equal(notifs[0].userId, 2);
    assert.equal(notifs[0].type, 'content_submission');

    const hist = h.getRows(MONGO_COLLECTIONS.creatorContentHistory);
    assert.equal(hist.length, 1);
    assert.equal(hist[0].action, 'submitted_for_review');

    // Idempotent clientPublishKey lookup
    const replay = await findContentByClientPublishKeyMongo(1, 'pub-key-1', { db: h.db });
    assert.equal(replay?.id, created.id);

    // Duplicate slug -> 409
    await assert.rejects(
      () => createContentMongo(makeCreateInput({ clientPublishKey: 'pub-key-2' }), { db: h.db, client: h.client }),
      (err: any) => err.httpStatus === 409
    );

    // Missing category / subject -> 400
    await assert.rejects(
      () => createContentMongo(makeCreateInput({ slug: 'unique-slug-1', categoryId: 999 }), { db: h.db, client: h.client }),
      (err: any) => err.httpStatus === 400
    );
    await assert.rejects(
      () => createContentMongo(makeCreateInput({ slug: 'unique-slug-2', subjectId: 999 }), { db: h.db, client: h.client }),
      (err: any) => err.httpStatus === 400
    );
  });

  it('retrieves active draft, edit bundle, updates tags/external video, and rejects concurrent mismatch', async () => {
    const h = createMockContentMongoHarness();
    seedBaseline(h);

    const draft = await createContentMongo(makeCreateInput({ status: 'draft' }), { db: h.db, client: h.client });
    const active = await getActiveDraftForCreatorMongo(1, { db: h.db });
    assert.equal(active?.content.id, draft.id);
    assert.equal(active?.tags.length, 2);
    assert.equal(active?.files.length, 2);

    const bundle = await getContentBundleForEditMongo(draft.id, { db: h.db });
    assert.equal(bundle?.copyrightDeclarations.length, 4);

    const existingVideo = bundle!.files.find((f) => f.fileType === 'video')!;
    const updated = await updateContentMongo(
      {
        contentId: draft.id,
        actorName: 'Dr. Creator',
        previousStatus: 'draft',
        previousRejectionReason: null,
        creatorId: 1,
        title: 'Newton Laws Notes v2',
        authorName: 'Dr. Creator',
        publisherName: 'ScholarPress',
        shortDescription: 'Updated chapter notes on Newton laws.',
        detailedDescriptionHtml: '<p>Updated detail</p>',
        bodyHtml: '<p>Updated body content</p>',
        previewHtml: '<p>Updated preview</p>',
        coverImageUrl: null,
        categoryId: 1,
        subjectId: 10,
        language: 'English',
        contentType: 'Educational Notes',
        classLevel: 'Class 11',
        chapter: 'Laws of Motion',
        topic: 'Momentum',
        chapterOrder: 1,
        durationSeconds: null,
        studyLabel: 'Exam Prep',
        isFree: true,
        priceInr: '0.00',
        visibility: 'public',
        allowDownload: true,
        allowComments: true,
        allowReviews: true,
        wizardStep: 4,
        wizardMeta: null,
        clientPublishKey: 'pub-key-1',
        ownershipConfirmed: true,
        status: 'draft',
        rejectionReason: null,
        publishedAt: null,
        readingTimeMins: 10,
        tags: ['Mechanics', 'JEE'],
        externalVideoUpdate: {
          provided: true,
          normalizedUrl: 'https://www.youtube.com/embed/xyz789',
          videoTitle: 'Updated Motion Lecture',
          existingFileIds: [existingVideo.id],
        },
        historyAction: 'updated',
      },
      { db: h.db, client: h.client }
    );
    assert.equal(updated.title, 'Newton Laws Notes v2');
    assert.equal(updated.isFree, true);
    assert.equal(updated.priceInr, '0.00');

    const refreshed = await getContentBundleForEditMongo(draft.id, { db: h.db });
    assert.deepEqual(refreshed?.tags.map((t) => t.tag), ['mechanics', 'jee']);
    assert.equal(
      refreshed?.files.find((f) => f.id === existingVideo.id)?.externalVideoUrl,
      'https://www.youtube.com/embed/xyz789'
    );

    // Removing external video deletes record
    await updateContentMongo(
      {
        contentId: draft.id,
        actorName: 'Dr. Creator',
        previousStatus: 'draft',
        previousRejectionReason: null,
        creatorId: 1,
        title: 'Newton Laws Notes v2',
        authorName: 'Dr. Creator',
        publisherName: 'ScholarPress',
        shortDescription: 'Updated chapter notes on Newton laws.',
        detailedDescriptionHtml: '<p>Updated detail</p>',
        bodyHtml: '<p>Updated body content</p>',
        previewHtml: '<p>Updated preview</p>',
        coverImageUrl: null,
        categoryId: 1,
        subjectId: 10,
        language: 'English',
        contentType: 'Educational Notes',
        classLevel: 'Class 11',
        chapter: 'Laws of Motion',
        topic: 'Momentum',
        chapterOrder: 1,
        durationSeconds: null,
        studyLabel: 'Exam Prep',
        isFree: true,
        priceInr: '0.00',
        visibility: 'public',
        allowDownload: true,
        allowComments: true,
        allowReviews: true,
        wizardStep: 4,
        wizardMeta: null,
        clientPublishKey: 'pub-key-1',
        ownershipConfirmed: true,
        status: 'draft',
        rejectionReason: null,
        publishedAt: null,
        readingTimeMins: 10,
        externalVideoUpdate: {
          provided: true,
          normalizedUrl: null,
          videoTitle: '',
          existingFileIds: [existingVideo.id],
        },
        historyAction: 'updated',
      },
      { db: h.db, client: h.client }
    );
    assert.equal(await getContentFileByIdMongo(existingVideo.id, { db: h.db }), null);

    // Concurrent status mismatch -> 409
    await assert.rejects(
      () =>
        updateContentMongo(
          {
            contentId: draft.id,
            actorName: 'Dr. Creator',
            previousStatus: 'approved', // actual is 'draft'
            previousRejectionReason: null,
            creatorId: 1,
            title: 'Stale',
            authorName: null,
            publisherName: null,
            shortDescription: 'Stale',
            detailedDescriptionHtml: null,
            bodyHtml: null,
            previewHtml: null,
            coverImageUrl: null,
            categoryId: 1,
            subjectId: 10,
            language: 'English',
            contentType: 'Educational Notes',
            classLevel: null,
            chapter: null,
            topic: null,
            chapterOrder: null,
            durationSeconds: null,
            studyLabel: null,
            isFree: true,
            priceInr: '0.00',
            visibility: 'public',
            allowDownload: true,
            allowComments: true,
            allowReviews: true,
            wizardStep: 1,
            wizardMeta: null,
            clientPublishKey: null,
            ownershipConfirmed: true,
            status: 'draft',
            rejectionReason: null,
            publishedAt: null,
            readingTimeMins: 1,
            historyAction: 'updated',
          },
          { db: h.db, client: h.client }
        ),
      (err: any) => err.httpStatus === 409
    );
  });

  it('handles full status lifecycle: submit -> changes_requested -> resubmit -> approve -> move-to-draft & moderation guards', async () => {
    const h = createMockContentMongoHarness();
    seedBaseline(h);

    const draft = await createContentMongo(makeCreateInput({ status: 'draft' }), { db: h.db, client: h.client });

    // Submit draft -> pending
    const submitted = await publishOrSubmitContentMongo(
      {
        contentId: draft.id,
        actorId: 1,
        actorName: 'Dr. Creator',
        actorRole: 'creator',
        expectedStatus: 'draft',
        nextStatus: 'pending',
        visibility: 'public',
        allowDownload: true,
        allowComments: true,
        allowReviews: true,
        clientPublishKey: 'submit-1',
        ownershipConfirmed: true,
        publishedAt: null,
      },
      { db: h.db, client: h.client }
    );
    assert.equal(submitted.idempotentReplay, false);
    assert.equal(submitted.content.status, 'pending');

    // Concurrent duplicate submit -> idempotentReplay: true
    const replay = await publishOrSubmitContentMongo(
      {
        contentId: draft.id,
        actorId: 1,
        actorName: 'Dr. Creator',
        actorRole: 'creator',
        expectedStatus: 'draft',
        nextStatus: 'pending',
        visibility: 'public',
        allowDownload: true,
        allowComments: true,
        allowReviews: true,
        clientPublishKey: 'submit-1',
        ownershipConfirmed: true,
        publishedAt: null,
      },
      { db: h.db, client: h.client }
    );
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.content.status, 'pending');

    // Moderator changes_requested requires >= 5 chars feedback
    await assert.rejects(
      () =>
        moderateContentAdminMongo(
          { contentId: draft.id, reviewerId: 2, status: 'changes_requested', feedback: 'fix' },
          { db: h.db, client: h.client }
        ),
      (err: any) => err.httpStatus === 400
    );

    // Moderator requests changes + sets customCommissionRate out of range -> 400
    await assert.rejects(
      () =>
        moderateContentAdminMongo(
          { contentId: draft.id, reviewerId: 2, customCommissionRate: 25 },
          { db: h.db, client: h.client }
        ),
      (err: any) => err.httpStatus === 400
    );

    const requested = await moderateContentAdminMongo(
      {
        contentId: draft.id,
        reviewerId: 2,
        status: 'changes_requested',
        feedback: 'Please add diagrams to chapter 1.',
        customCommissionRate: 12.5,
      },
      { db: h.db, client: h.client }
    );
    assert.equal(requested.status, 'changes_requested');
    assert.equal(requested.rejectionReason, 'Please add diagrams to chapter 1.');
    assert.equal(requested.customCommissionRate, '12.50');

    // Resubmit clears rejectionReason
    const resubmitted = await publishOrSubmitContentMongo(
      {
        contentId: draft.id,
        actorId: 1,
        actorName: 'Dr. Creator',
        actorRole: 'creator',
        expectedStatus: 'changes_requested',
        nextStatus: 'pending',
        visibility: 'public',
        allowDownload: true,
        allowComments: true,
        allowReviews: true,
        clientPublishKey: 'resubmit-1',
        ownershipConfirmed: true,
        publishedAt: null,
      },
      { db: h.db, client: h.client }
    );
    assert.equal(resubmitted.content.status, 'pending');
    assert.equal(resubmitted.content.rejectionReason, null);

    // Admin approves & features
    const approved = await moderateContentAdminMongo(
      { contentId: draft.id, reviewerId: 2, status: 'approved', isFeatured: true },
      { db: h.db, client: h.client }
    );
    assert.equal(approved.status, 'approved');
    assert.equal(approved.isFeatured, true);
    assert.ok(approved.publishedAt instanceof Date);

    // Settings update
    const updatedSettings = await updateContentSettingsMongo(
      draft.id,
      { visibility: 'members', allowDownload: false, allowComments: true, allowReviews: false },
      { db: h.db }
    );
    assert.equal(updatedSettings?.visibility, 'members');
    assert.equal(updatedSettings?.allowDownload, false);
    assert.equal(updatedSettings?.allowReviews, false);

    // Move to draft
    const unpublished = await moveContentToDraftMongo(draft.id, { db: h.db, client: h.client });
    assert.equal(unpublished.status, 'draft');

    // Moving a draft again -> 400
    await assert.rejects(
      () => moveContentToDraftMongo(draft.id, { db: h.db, client: h.client }),
      (err: any) => err.httpStatus === 400
    );

    // Audit log recorded for moderation
    assert.equal(h.getRows(MONGO_COLLECTIONS.auditLogs).length, 2);
  });

  it('duplicates content with reset stats, copied tags/files, and remapped coverImageUrl', async () => {
    const h = createMockContentMongoHarness();
    seedBaseline(h);

    const src = await createContentMongo(
      makeCreateInput({ status: 'approved', publishedAt: new Date(), externalVideo: null, links: [] }),
      { db: h.db, client: h.client }
    );
    const coverFile = await insertContentFileMongo(
      {
        contentId: src.id,
        fileType: 'cover',
        originalName: 'cover.png',
        storagePath: 'cover-1.png',
        storageProvider: 'local',
        sha256Hash: 'a'.repeat(64),
        mimeType: 'image/png',
        sizeBytes: 1234,
        isPreview: true,
      },
      { db: h.db }
    );
    await updateContentCoverUrlMongo(src.id, `/api/catalog/files/${coverFile.id}`, { db: h.db });

    // Bump source counters to confirm copy resets them
    await h.db.collection(MONGO_COLLECTIONS.contents).updateOne(
      { id: src.id },
      { $set: { viewsCount: 500, purchasesCount: 25, isFeatured: true } }
    );

    const { content: copy, fileMappings } = await duplicateContentMongo(
      {
        sourceContentId: src.id,
        copyTitle: 'Newton Laws Notes (Copy)',
        copySlug: 'newton-laws-notes-copy',
        clonedFiles: [
          {
            oldFileId: coverFile.id,
            fileType: 'cover',
            originalName: 'cover.png',
            storagePath: 'cover-copy.png',
            storageProvider: 'local',
            storageKey: null,
            sha256Hash: 'a'.repeat(64),
            mimeType: 'image/png',
            sizeBytes: 1234,
            isPreview: true,
            externalVideoUrl: null,
          },
        ],
      },
      { db: h.db, client: h.client }
    );

    assert.equal(copy.status, 'draft');
    assert.equal(copy.viewsCount, 0);
    assert.equal(copy.purchasesCount, 0);
    assert.equal(copy.isFeatured, false);
    assert.equal(copy.publishedAt, null);
    assert.equal(fileMappings.length, 1);
    assert.equal(copy.coverImageUrl, `/api/catalog/files/${fileMappings[0].newFileId}`);
    assert.equal(h.getRows(MONGO_COLLECTIONS.contentTags).filter((t) => t.contentId === copy.id).length, 2);
  });

  it('supports file dedup lookups, cross-content ref counts, and transactional file deletion cascade', async () => {
    const h = createMockContentMongoHarness();
    seedBaseline(h);

    const sha = 'b'.repeat(64);
    const f1 = await insertContentFileMongo(
      {
        contentId: 10,
        fileType: 'pdf',
        originalName: 'doc.pdf',
        storagePath: 'shared.pdf',
        storageProvider: 'local',
        sha256Hash: sha,
        mimeType: 'application/pdf',
        sizeBytes: 5000,
        isPreview: false,
      },
      { db: h.db }
    );
    await insertContentFileMongo(
      {
        contentId: 20,
        fileType: 'pdf',
        originalName: 'doc-copy.pdf',
        storagePath: 'shared.pdf',
        storageProvider: 'local',
        sha256Hash: sha,
        mimeType: 'application/pdf',
        sizeBytes: 5000,
        isPreview: false,
      },
      { db: h.db }
    );
    const fS3 = await insertContentFileMongo(
      {
        contentId: 10,
        fileType: 'pdf',
        originalName: 'cloud.pdf',
        storagePath: 'contents/10/cloud.pdf',
        storageProvider: 's3',
        storageKey: 'contents/10/cloud.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 7000,
        isPreview: false,
      },
      { db: h.db }
    );
    await insertContentFileMongo(
      {
        contentId: 10,
        fileType: 'video',
        originalName: 'YT',
        storagePath: 'external',
        storageProvider: 'external',
        externalVideoUrl: 'https://www.youtube.com/embed/vid1',
        mimeType: 'video/external',
        sizeBytes: 0,
        isPreview: false,
      },
      { db: h.db }
    );

    // Seed content_downloads (and unrelated content_view_sessions) referencing f1 to verify SET NULL cascade fix (Sub-Phase 4A)
    h.seed(MONGO_COLLECTIONS.contentDownloads, [{ id: 1, contentId: 10, fileId: f1.id, userId: 1 }]);
    h.seed(MONGO_COLLECTIONS.contentViewSessions, [{ id: 1, contentId: 10, fileId: f1.id, userId: 1 }]);

    assert.equal((await findContentFileBySha256Mongo(10, sha, { db: h.db }))?.id, f1.id);
    assert.equal((await findContentFileByStorageKeyMongo(10, 'contents/10/cloud.pdf', { db: h.db }))?.id, fS3.id);
    assert.equal(
      (await findContentFileByExternalUrlMongo(10, 'https://www.youtube.com/embed/vid1', { db: h.db }))?.fileType,
      'video'
    );

    assert.equal(await countOtherContentFileLocalRefsMongo('shared.pdf', { excludeFileId: f1.id }, { db: h.db }), 1);
    assert.equal(await countOtherContentFileS3RefsMongo('contents/10/cloud.pdf', { excludeFileId: fS3.id }, { db: h.db }), 0);

    const deleted = await deleteContentFileRecordMongo(f1.id, { db: h.db, client: h.client });
    assert.equal(deleted, true);
    assert.equal(h.getRows(MONGO_COLLECTIONS.contentDownloads)[0].fileId, null);
    assert.equal(h.getRows(MONGO_COLLECTIONS.contentViewSessions)[0].fileId, f1.id);
    assert.equal(await getContentFileByIdMongo(f1.id, { db: h.db }), null);
  });

  it('handles soft-delete, recovery (including 410 expired), financial protection 409, permanent delete cascade, and rollback', async () => {
    const h = createMockContentMongoHarness();
    seedBaseline(h);

    const item = await createContentMongo(makeCreateInput({ status: 'approved', publishedAt: new Date() }), {
      db: h.db,
      client: h.client,
    });

    // Soft-delete
    const delRes = await softDeleteContentMongo(
      { contentId: item.id, deletedBy: 1, retentionMs: 15 * 86400_000, retentionDays: 15 },
      { db: h.db, client: h.client }
    );
    assert.equal(delRes.alreadyDeleted, false);
    const softDeleted = await getContentByIdMongo(item.id, { db: h.db });
    assert.equal(softDeleted?.status, 'deleted');
    assert.equal(softDeleted?.previousStatus, 'approved');

    // Recover restores previousStatus
    const rec = await recoverContentMongo(item.id, { db: h.db, client: h.client });
    assert.equal(rec.restoredStatus, 'approved');
    assert.equal(rec.content.deletedAt, null);

    // Expired soft-delete -> findExpiredDeletedContentsMongo + recover returns 410
    await softDeleteContentMongo(
      { contentId: item.id, deletedBy: 1, retentionMs: -1000, retentionDays: 15 },
      { db: h.db, client: h.client }
    );
    const expired = await findExpiredDeletedContentsMongo(new Date(), { db: h.db });
    assert.equal(expired.length, 1);
    await assert.rejects(
      () => recoverContentMongo(item.id, { db: h.db, client: h.client }),
      (err: any) => err.httpStatus === 410
    );

    // Financial protection blocks permanent delete with 409
    h.seed(MONGO_COLLECTIONS.purchases, [{ id: 1, contentId: item.id, userId: 2 }]);
    assert.equal(await checkContentFinancialProtectionMongo(item.id, { db: h.db }), true);
    await assert.rejects(
      () =>
        permanentlyDeleteContentMongo(
          { contentId: item.id, historyAction: 'permanently_deleted', historyDetails: {} },
          { db: h.db, client: h.client }
        ),
      (err: any) => err.httpStatus === 409
    );

    // Remove purchase ref -> permanent delete succeeds & cascades tags/files/declarations
    h.store.set(MONGO_COLLECTIONS.purchases, []);
    await permanentlyDeleteContentMongo(
      { contentId: item.id, historyAction: 'permanently_deleted', historyDetails: { slug: item.slug } },
      { db: h.db, client: h.client }
    );
    assert.equal(await getContentByIdMongo(item.id, { db: h.db }), null);
    assert.equal(h.getRows(MONGO_COLLECTIONS.contentTags).length, 0);
    assert.equal(h.getRows(MONGO_COLLECTIONS.contentFiles).length, 0);
    assert.equal(h.getRows(MONGO_COLLECTIONS.copyrightDeclarations).length, 0);

    // Transaction rollback test on permanent delete failure
    const failing = createMockContentMongoHarness({ failOnDeleteCollection: MONGO_COLLECTIONS.contents });
    seedBaseline(failing);
    const item2 = await createContentMongo(makeCreateInput({ slug: 'rollback-item' }), {
      db: failing.db,
      client: failing.client,
    });
    await assert.rejects(() =>
      permanentlyDeleteContentMongo(
        { contentId: item2.id, historyAction: 'permanently_deleted', historyDetails: {} },
        { db: failing.db, client: failing.client }
      )
    );
    assert.ok(await getContentByIdMongo(item2.id, { db: failing.db }));
    assert.equal(failing.getRows(MONGO_COLLECTIONS.contentTags).length, 2);
    assert.equal(failing.stats().txAborts, 1);
  });

  it('retrieves public content detail meta, cover meta, admin list, and admin details', async () => {
    const h = createMockContentMongoHarness();
    seedBaseline(h);

    const item = await createContentMongo(
      makeCreateInput({ status: 'approved', publishedAt: new Date(), coverImageUrl: '/api/catalog/files/99' }),
      { db: h.db, client: h.client }
    );
    await createContentMongo(
      makeCreateInput({
        title: 'Kinematics Guide',
        slug: 'kinematics-guide',
        status: 'approved',
        publishedAt: new Date(),
        clientPublishKey: 'k-2',
        externalVideo: null,
        links: [],
      }),
      { db: h.db, client: h.client }
    );

    const coverMeta = await getContentCoverMetaMongo(item.id, { db: h.db });
    assert.equal(coverMeta?.coverImageUrl, '/api/catalog/files/99');

    const detail = await getPublicContentDetailMetaMongo(item.slug, { db: h.db });
    assert.equal(detail?.content.id, item.id);
    assert.equal(detail?.categoryName, 'Physics');
    assert.equal(detail?.subjectName, 'Mechanics');
    assert.equal(detail?.creatorProfile.displayName, 'Creator Studio');
    assert.equal(detail?.related.length, 1);
    assert.equal(detail?.related[0].slug, 'kinematics-guide');

    const adminList = await listAdminContentsMongo('approved', { db: h.db });
    assert.equal(adminList.length, 2);
    assert.equal(adminList[0].creatorEmail, 'creator@example.com');

    const adminDetails = await getAdminContentDetailsMongo(item.id, { db: h.db });
    assert.equal(adminDetails?.files.length, 2);
    assert.equal(adminDetails?.declarations.length, 4);
  });

  it('validates copyright declarations, blocks NoSQL injection, detects Mongo outages, and declares Sub-Phase D schema metadata', async () => {
    const h = createMockContentMongoHarness();
    seedBaseline(h);

    const partial = buildCopyrightDeclarationMap({ originalWork: true, rightsToPublish: false }, false);
    assert.equal(partial.allValid, false);

    const ok = await upsertCopyrightDeclarationsMongo(
      1,
      1,
      { originalWork: true, rightsToPublish: true, termsAccepted: true, educationalAppropriate: true },
      false,
      { db: h.db }
    );
    assert.equal(ok, true);

    await assert.rejects(() => getContentByIdMongo(-5, { db: h.db }));
    await assert.rejects(() =>
      findContentByClientPublishKeyMongo(1, { $ne: '' } as unknown as string, { db: h.db })
    );
    await assert.rejects(() =>
      getPublicContentDetailMetaMongo({ $gt: '' } as unknown as string, { db: h.db })
    );

    assert.equal(isMongoContentUnavailableError(new MongoConfigError('NOT_CONFIGURED', 'missing')), true);
    assert.equal(isMongoContentUnavailableError(Object.assign(new Error('bad'), { httpStatus: 400 })), false);

    // Sub-Phase D schema metadata checks (dry-run only)
    assert.equal(MONGO_CONTENT_FILE_DELETE_RULES.length, 1);
    assert.equal(MONGO_CONTENT_FILE_DELETE_RULES[0].childCollection, MONGO_COLLECTIONS.contentDownloads);
    assert.equal(MONGO_CONTENT_FILE_DELETE_RULES[0].foreignField, 'fileId');
    assert.equal(MONGO_CONTENT_FILE_DELETE_RULES[0].onDelete, 'set_null');

    assert.ok(MONGO_VALIDATORS.length >= 14);
    const valCols = new Set(MONGO_VALIDATORS.map((v) => v.collection));
    assert.ok(valCols.has(MONGO_COLLECTIONS.contentFiles));
    assert.ok(valCols.has(MONGO_COLLECTIONS.contentTags));
    assert.ok(valCols.has(MONGO_COLLECTIONS.copyrightDeclarations));

    const contentsVal = MONGO_VALIDATORS.find((v) => v.collection === MONGO_COLLECTIONS.contents)!;
    const statusEnum = (contentsVal.validator as any).$jsonSchema.properties.status.enum as string[];
    assert.ok(statusEnum.includes('changes_requested'));

    const idxNames = new Set(MONGO_INDEX_DEFINITIONS.map((i) => i.name));
    for (const expectedIdx of [
      'idx_contents_creator_status_updated',
      'idx_contents_creator_publish_key',
      'idx_contents_deleted_purge',
      'idx_content_files_s3_key',
      'idx_content_files_local_path',
      'idx_content_files_ext_url',
    ]) {
      assert.ok(idxNames.has(expectedIdx), `Missing index ${expectedIdx}`);
    }

    const dryIdx = await ensureMongoIndexes({} as Db, {
      onlyCollections: [MONGO_COLLECTIONS.contents, MONGO_COLLECTIONS.contentFiles],
    });
    assert.equal(dryIdx.dryRun, true);

    const dryVal = await applyMongoValidators({} as Db, {
      onlyCollections: [
        MONGO_COLLECTIONS.contentFiles,
        MONGO_COLLECTIONS.contentTags,
        MONGO_COLLECTIONS.copyrightDeclarations,
      ],
    });
    assert.equal(dryVal.dryRun, true);
    assert.deepEqual(dryVal.applied, ['content_files', 'content_tags', 'copyright_declarations']);
  });
});
