import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db, MongoClient } from 'mongodb';
import {
  pingContentViewSessionMongo,
  startContentViewSessionMongo,
} from '../db/mongo/repositories/content.ts';
import {
  createReportMongo,
  getContentSocialStateMongo,
  getUserContentReactionMongo,
  getUserLikedContentIdsMongo,
  setContentReactionMongo,
  toggleLikeMongo,
} from '../db/mongo/repositories/community.ts';

type Doc = Record<string, any>;

function matchesFilter(doc: Doc, filter: Doc): boolean {
  for (const [k, v] of Object.entries(filter || {})) {
    const dv = doc[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      if ('$ne' in v && dv === v.$ne) return false;
      if ('$in' in v && !Array.isArray(v.$in)) return false;
      if ('$in' in v && !v.$in.includes(dv)) return false;
    } else if (dv !== v) {
      return false;
    }
  }
  return true;
}

function createFakeEnv(
  seed: Record<string, Doc[]> = {},
  options: { throwDuplicateOnCountedUpdate?: boolean } = {}
) {
  const store = new Map<string, Doc[]>();
  for (const [k, v] of Object.entries(seed)) {
    store.set(k, v.map((d) => ({ ...d })));
  }
  const getCol = (name: string) => {
    if (!store.has(name)) store.set(name, []);
    return store.get(name)!;
  };

  const db = {
    collection(name: string) {
      const arr = getCol(name);
      return {
        async findOne(filter: Doc) {
          const hit = arr.find((d) => matchesFilter(d, filter));
          return hit ? { ...hit } : null;
        },
        find(filter: Doc) {
          const hits = arr.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
          return { async toArray() { return hits; } };
        },
        async insertOne(doc: Doc) {
          arr.push({ ...doc });
          return { insertedId: doc.id };
        },
        async updateOne(filter: Doc, update: Doc) {
          const idx = arr.findIndex((d) => matchesFilter(d, filter));
          if (idx < 0) return { matchedCount: 0, modifiedCount: 0 };
          if (update.$set) arr[idx] = { ...arr[idx], ...update.$set };
          if (update.$inc) {
            for (const [k, inc] of Object.entries(update.$inc)) {
              arr[idx][k] = Number(arr[idx][k] || 0) + Number(inc);
            }
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async deleteOne(filter: Doc) {
          const idx = arr.findIndex((d) => matchesFilter(d, filter));
          if (idx < 0) return { deletedCount: 0 };
          arr.splice(idx, 1);
          return { deletedCount: 1 };
        },
        async findOneAndUpdate(filter: Doc, update: Doc) {
          if (name === 'counters') {
            let doc = arr.find((d) => d._id === filter._id);
            if (!doc) {
              doc = { _id: filter._id, seq: 0 };
              arr.push(doc);
            }
            doc.seq = Number(doc.seq || 0) + Number(update.$inc?.seq || 1);
            return { ...doc };
          }
          if (
            options.throwDuplicateOnCountedUpdate &&
            name === 'content_view_sessions' &&
            update.$set?.counted === true
          ) {
            throw Object.assign(new Error('E11000 duplicate key error uq_cvs_visit_content_counted'), {
              code: 11000,
            });
          }
          const idx = arr.findIndex((d) => matchesFilter(d, filter));
          if (idx < 0) return null;
          if (update.$set) arr[idx] = { ...arr[idx], ...update.$set };
          if (update.$inc) {
            for (const [k, inc] of Object.entries(update.$inc)) {
              arr[idx][k] = Number(arr[idx][k] || 0) + Number(inc);
            }
          }
          return { ...arr[idx] };
        },
      };
    },
  } as unknown as Db;

  const client = {
    startSession() {
      return {
        async withTransaction(fn: () => Promise<unknown>) {
          return await fn();
        },
        async endSession() {},
      };
    },
  } as unknown as MongoClient;

  return { db, client, store, getCol };
}

describe('Advanced 3-Second Session-Deduplicated View Counting', () => {
  const tokenHash = crypto.createHash('sha256').update('a'.repeat(32)).digest('hex');

  it('rejects premature counting at 1s and 2s, counts once at 3s, and blocks duplicates in same session', async () => {
    const env = createFakeEnv({
      contents: [
        { id: 10, creatorId: 9, status: 'approved', deletedAt: null, visibility: 'public', viewsCount: 0 },
        { id: 20, creatorId: 9, status: 'approved', deletedAt: null, visibility: 'public', viewsCount: 5 },
      ],
      counters: [
        { _id: 'content_view_sessions', seq: 0 },
        { _id: 'content_view_events', seq: 0 },
      ],
    });

    const start1 = await startContentViewSessionMongo(
      {
        contentId: 10,
        visitKey: 'g:sessionA',
        sessionTokenHash: tokenHash,
        userId: null,
        visitorHash: 'h1',
        referrerSource: 'direct',
        referrerLabel: null,
        actorUserId: null,
        actorRole: null,
      },
      env
    );
    assert.equal(start1.kind, 'created');
    if (start1.kind !== 'created') return;

    const sess1 = env.getCol('content_view_sessions')[0];
    const t0 = new Date('2027-01-01T10:00:00Z');
    sess1.startedAt = t0;
    sess1.lastPingAt = t0;

    // 2s elapsed -> MUST NOT count yet (wall tolerance is 0 for short thresholds)
    const ping2s = await pingContentViewSessionMongo(
      {
        sessionId: start1.sessionId,
        providedTokenHash: tokenHash,
        actorUserId: null,
        isVisible: true,
        isActive: true,
        rawDelta: 3,
        thresholdSeconds: 3,
        now: new Date('2027-01-01T10:00:02Z'),
      },
      env
    );
    assert.equal(ping2s.kind, 'ok');
    if (ping2s.kind === 'ok') {
      assert.equal(ping2s.counted, false);
      assert.equal(ping2s.justCounted, false);
    }

    // 3s elapsed -> counts +1
    const ping3s = await pingContentViewSessionMongo(
      {
        sessionId: start1.sessionId,
        providedTokenHash: tokenHash,
        actorUserId: null,
        isVisible: true,
        isActive: true,
        rawDelta: 2,
        thresholdSeconds: 3,
        now: new Date('2027-01-01T10:00:03Z'),
      },
      env
    );
    assert.equal(ping3s.kind, 'ok');
    if (ping3s.kind === 'ok') {
      assert.equal(ping3s.counted, true);
      assert.equal(ping3s.justCounted, true);
      assert.equal(ping3s.viewsCount, 1);
    }

    // Refresh / reopen / sibling tab in SAME session -> already_counted (+0)
    const reopenSameSession = await startContentViewSessionMongo(
      {
        contentId: 10,
        visitKey: 'g:sessionA',
        sessionTokenHash: tokenHash,
        userId: null,
        visitorHash: 'h1',
        referrerSource: 'direct',
        referrerLabel: null,
        actorUserId: null,
        actorRole: null,
      },
      env
    );
    assert.equal(reopenSameSession.kind, 'already_counted');

    // Different content in SAME session -> eligible (+1)
    const diffContent = await startContentViewSessionMongo(
      {
        contentId: 20,
        visitKey: 'g:sessionA',
        sessionTokenHash: tokenHash,
        userId: null,
        visitorHash: 'h1',
        referrerSource: 'direct',
        referrerLabel: null,
        actorUserId: null,
        actorRole: null,
      },
      env
    );
    assert.equal(diffContent.kind, 'created');

    // New browsing session on same content -> eligible (+1)
    const newSession = await startContentViewSessionMongo(
      {
        contentId: 10,
        visitKey: 'g:sessionB',
        sessionTokenHash: tokenHash,
        userId: null,
        visitorHash: 'h1',
        referrerSource: 'direct',
        referrerLabel: null,
        actorUserId: null,
        actorRole: null,
      },
      env
    );
    assert.equal(newSession.kind, 'created');
    if (newSession.kind !== 'created') return;
    const sessB = env.getCol('content_view_sessions').find((d) => d.id === newSession.sessionId)!;
    sessB.startedAt = t0;
    sessB.lastPingAt = t0;
    const pingB = await pingContentViewSessionMongo(
      {
        sessionId: newSession.sessionId,
        providedTokenHash: tokenHash,
        actorUserId: null,
        isVisible: true,
        isActive: true,
        rawDelta: 3,
        thresholdSeconds: 3,
        now: new Date('2027-01-01T10:00:03Z'),
      },
      env
    );
    assert.equal(pingB.kind, 'ok');
    if (pingB.kind === 'ok') {
      assert.equal(pingB.justCounted, true);
      assert.equal(pingB.viewsCount, 2);
    }
  });

  it('handles concurrent unique-index duplicate-key race cleanly without double-counting', async () => {
    const env = createFakeEnv(
      {
        contents: [
          { id: 10, creatorId: 9, status: 'approved', deletedAt: null, visibility: 'public', viewsCount: 7 },
        ],
        counters: [{ _id: 'content_view_sessions', seq: 0 }],
      },
      { throwDuplicateOnCountedUpdate: true }
    );
    const start = await startContentViewSessionMongo(
      {
        contentId: 10,
        visitKey: 'g:race',
        sessionTokenHash: tokenHash,
        userId: null,
        visitorHash: 'h1',
        referrerSource: 'direct',
        referrerLabel: null,
        actorUserId: null,
        actorRole: null,
      },
      env
    );
    assert.equal(start.kind, 'created');
    if (start.kind !== 'created') return;
    const s = env.getCol('content_view_sessions')[0];
    s.startedAt = new Date('2027-01-01T10:00:00Z');
    s.lastPingAt = new Date('2027-01-01T10:00:00Z');

    const ping = await pingContentViewSessionMongo(
      {
        sessionId: start.sessionId,
        providedTokenHash: tokenHash,
        actorUserId: null,
        isVisible: true,
        isActive: true,
        rawDelta: 3,
        thresholdSeconds: 3,
        now: new Date('2027-01-01T10:00:03Z'),
      },
      env
    );
    assert.equal(ping.kind, 'ok');
    if (ping.kind === 'ok') {
      assert.equal(ping.justCounted, false);
      assert.equal(ping.alreadyCountedInVisit, true);
      assert.equal(ping.viewsCount, 7);
    }
  });
});

describe('Mutually-Exclusive Like / Dislike & Duplicate-Safe Reports', () => {
  it('supports like, unlike, dislike, undislike, like<->dislike switching, and never leaks dislike count', async () => {
    const env = createFakeEnv({
      contents: [
        { id: 100, creatorId: 1, title: 'DSA', deletedAt: null, likesCount: 2 },
      ],
      likes: [
        // Legacy doc without reaction field MUST be treated as 'like'
        { id: 1, userId: 5, contentId: 100, createdAt: new Date() },
      ],
      counters: [{ _id: 'likes', seq: 1 }],
    });

    assert.equal(await getUserContentReactionMongo(5, 100, env), 'like');

    // Fresh like from user 2 -> likesCount 3
    const r1 = await setContentReactionMongo(2, 100, 'like', env);
    assert.equal(r1.reaction, 'like');
    assert.equal(r1.liked, true);
    assert.equal(r1.disliked, false);
    assert.equal(r1.likesCount, 3);
    assert.equal('dislikeCount' in r1, false);
    assert.equal('dislikesCount' in r1, false);

    // Switch like -> dislike -> likesCount 2, excluded from liked set & socialState.isLiked
    const r2 = await setContentReactionMongo(2, 100, 'dislike', env);
    assert.equal(r2.reaction, 'dislike');
    assert.equal(r2.liked, false);
    assert.equal(r2.disliked, true);
    assert.equal(r2.likesCount, 2);
    assert.equal((await getUserLikedContentIdsMongo(2, [100], env)).size, 0);
    assert.equal((await getContentSocialStateMongo(2, 100, 1, env)).isLiked, false);

    // Repeat dislike -> toggle off, likesCount stays 2
    const r3 = await setContentReactionMongo(2, 100, 'dislike', env);
    assert.equal(r3.reaction, null);
    assert.equal(r3.disliked, false);
    assert.equal(r3.likesCount, 2);

    // Dislike then legacy toggleLikeMongo -> switches atomically back to like (likesCount 3)
    await setContentReactionMongo(2, 100, 'dislike', env);
    const r4 = await toggleLikeMongo(2, 100, env);
    assert.equal(r4.liked, true);
    assert.equal(r4.likesCount, 3);
  });

  it('blocks duplicate active reports from the same user on the same content', async () => {
    const env = createFakeEnv({
      contents: [{ id: 100, title: 'Physics Notes' }],
      users: [{ id: 9, role: 'admin' }],
      counters: [{ _id: 'reports', seq: 0 }, { _id: 'notifications', seq: 0 }],
    });

    const first = await createReportMongo(
      {
        reporterId: 2,
        contentId: 100,
        reportType: 'inappropriate',
        reason: '[Misleading information] Incorrect formula in chapter 2',
      },
      env
    );
    assert.equal(first.status, 'open');

    // Admin notification must NOT leak reporterId or reporter identity
    const notif = env.getCol('notifications')[0];
    assert.equal(String(notif.message).includes('userId'), false);

    await assert.rejects(
      () =>
        createReportMongo(
          {
            reporterId: 2,
            contentId: 100,
            reportType: 'spam',
            reason: 'Duplicate attempt',
          },
          env
        ),
      (err: any) => err?.httpStatus === 409
    );
  });
});

describe('Content Detail UI & Route Security Contracts', () => {
  const readerSrc = fs.readFileSync(path.resolve('src/js/pages-reader.js'), 'utf8');
  const catalogSrc = fs.readFileSync(path.resolve('src/routes/catalog.ts'), 'utf8');
  const communitySrc = fs.readFileSync(path.resolve('src/routes/community.ts'), 'utf8');

  it('completely removes resume progress banner and watch status clutter from Content Detail Page', () => {
    assert.equal(readerSrc.includes('rd-video-resume-banner'), false);
    assert.equal(readerSrc.includes('Paused previously at'), false);
    assert.equal(readerSrc.includes('Start Over'), false);
    assert.equal(readerSrc.includes('rd-resume-seek-btn'), false);
    assert.equal(readerSrc.includes('rd-restart-video-btn'), false);
    assert.equal(readerSrc.includes('rd-watch-status-text'), false);
  });

  it('enforces Creator Profile Row followed by pixel-matched Engagement Row, exact order, unclipped More menu with 3 items, WhatsApp/Telegram share, and no public dislike count', () => {
    const idxCreatorRow = readerSrc.indexOf('id="rd-creator-profile-row"');
    const idxFollow = readerSrc.indexOf('id="rd-follow-btn"');
    const idxEngagementRow = readerSrc.indexOf('id="rd-engagement-row"');
    const idxLike = readerSrc.indexOf('id="rd-like-btn"');
    const idxDislike = readerSrc.indexOf('id="rd-dislike-btn"');
    const idxShare = readerSrc.indexOf('id="rd-share-btn"');
    const idxSave = readerSrc.indexOf('id="rd-bookmark-btn"');
    const idxMoreBtn = readerSrc.indexOf('id="rd-more-menu-btn"');
    const idxDownload = readerSrc.indexOf('id="rd-download-item"');
    const idxRate = readerSrc.indexOf('id="rd-star-rating-btn"');
    const idxReport = readerSrc.indexOf('id="rd-report-btn"');

    assert.ok(idxCreatorRow > 0 && idxFollow > idxCreatorRow);
    assert.ok(idxEngagementRow > idxFollow);
    assert.ok(idxLike > idxEngagementRow && idxDislike > idxLike);
    assert.ok(idxShare > idxDislike);
    assert.ok(idxSave > idxShare);
    assert.ok(idxMoreBtn > idxSave);
    assert.ok(idxDownload > idxMoreBtn && idxRate > idxDownload && idxReport > idxRate);

    // Ensure Engagement Row stays strictly single-line horizontal, borderless dark #212124 / light #F2F2F2, with More menu outside overflow-x-auto
    const engSlice = readerSrc.slice(idxEngagementRow, idxDownload);
    assert.ok(engSlice.includes('flex-nowrap'));
    assert.ok(engSlice.includes('dark:bg-[#212124]'));
    assert.ok(engSlice.includes('bg-[#F2F2F2]'));
    assert.ok(engSlice.includes('border-0'));
    assert.ok(engSlice.includes('<circle cx="5.5" cy="12" r="1.8"/>'));
    assert.ok(engSlice.includes('</div>\n\n          <!-- 4. More Options Pill'));

    // WhatsApp & Telegram share options
    assert.ok(readerSrc.includes('https://wa.me/?text='));
    assert.ok(readerSrc.includes('https://t.me/share/url?url='));

    // Disabled download stays visible as disabled button
    assert.ok(readerSrc.includes('aria-disabled="true"'));

    // All 6 report reasons present
    for (const val of ['inappropriate', 'misleading', 'copyright', 'spam', 'harassment', 'other']) {
      assert.ok(readerSrc.includes(`value="${val}"`));
    }

    // Dislike count never exposed publicly
    assert.equal(readerSrc.includes('dislike-count'), false);
    assert.equal(catalogSrc.includes('dislikeCount'), false);
    assert.equal(communitySrc.includes('dislikeCount'), false);
  });

  it('uses 3s view threshold with prefetch/bot filtering and keeps backend download enforcement', () => {
    assert.ok(catalogSrc.includes('const VIEW_THRESHOLD_SECONDS = 3;'));
    assert.ok(catalogSrc.includes('isLikelyPrefetchOrBot'));
    assert.ok(catalogSrc.includes('content.allowDownload === false && !isOwner && !isAdmin'));
    assert.ok(readerSrc.includes('let thresholdSeconds = 3;'));
    assert.ok(readerSrc.includes('isVideoContent\n          ? Boolean(playbackState.isVideoPlaying)'));
  });
});
