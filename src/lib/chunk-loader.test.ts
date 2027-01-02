import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  canAttemptAutoReload,
  clearAutoReloadGuard,
  extractFailedAssetPath,
  getFriendlyChunkErrorMessage,
  importChunkWithRecovery,
  isChunkLoadError,
  markAutoReloadAttempt,
  probeAssetStatus,
  triggerControlledReload,
} from '../js/chunk-loader.js';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe('Chunk Loader — Error detection & path sanitization', () => {
  it('identifies dynamic-import / chunk errors across browsers and ignores ordinary errors', () => {
    assert.equal(
      isChunkLoadError(
        new TypeError(
          'Failed to fetch dynamically imported module: https://scholarpress.onrender.com/assets/pages-creator-upload-Blivy86e.js'
        )
      ),
      true
    );
    assert.equal(isChunkLoadError(new Error('Importing a module script failed.')), true);
    assert.equal(isChunkLoadError(new Error('error loading dynamically imported module')), true);
    assert.equal(isChunkLoadError(new Error('Unable to preload CSS for /assets/index-abc.css')), true);
    assert.equal(isChunkLoadError(Object.assign(new Error('boom'), { name: 'ChunkLoadError' })), true);
    assert.equal(isChunkLoadError(Object.assign(new Error('boom'), { code: 'CHUNK_LOAD_FAILED' })), true);

    // Ordinary runtime & API errors MUST NOT be treated as chunk load errors
    assert.equal(isChunkLoadError(new TypeError('Cannot read properties of undefined (reading id)')), false);
    assert.equal(isChunkLoadError(new Error('Unauthorized')), false);
    assert.equal(isChunkLoadError(null), false);
  });

  it('extracts sanitized /assets/... path without origin, query strings, or tokens', () => {
    const extracted = extractFailedAssetPath(
      new TypeError(
        'Failed to fetch dynamically imported module: https://scholarpress.onrender.com/assets/pages-creator-upload-Blivy86e.js?token=secret123#frag'
      )
    );
    assert.equal(extracted, '/assets/pages-creator-upload-Blivy86e.js');
    assert.equal(extractFailedAssetPath(new Error('Plain error without asset URL')), null);
  });
});

describe('Chunk Loader — Retry, stale-build detection & anti-loop guard', () => {
  it('retries transient chunk failures with backoff and recovers without reloading', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const mod = await importChunkWithRecovery(
      async () => {
        calls += 1;
        if (calls < 3) {
          throw new TypeError(
            'Failed to fetch dynamically imported module: https://scholarpress.onrender.com/assets/pages-creator-upload-abc123.js'
          );
        }
        return { ok: true };
      },
      {
        moduleName: 'pages-creator-upload',
        maxRetries: 2,
        baseDelayMs: 100,
        allowAutoReload: true,
        sleepFn: async (ms: number) => {
          sleeps.push(ms);
        },
      }
    );
    assert.deepEqual(mod, { ok: true });
    assert.equal(calls, 3);
    assert.equal(sleeps.length, 2);
    assert.ok(sleeps[1] > sleeps[0], 'backoff delay should increase');
  });

  it('rethrows ordinary non-chunk errors immediately without retry or reload', async () => {
    let calls = 0;
    let reloaded = false;
    await assert.rejects(
      () =>
        importChunkWithRecovery(
          async () => {
            calls += 1;
            throw new TypeError('Cannot read properties of null');
          },
          {
            moduleName: 'pages-creator',
            maxRetries: 2,
            reloadFn: () => {
              reloaded = true;
            },
          }
        ),
      /Cannot read properties of null/
    );
    assert.equal(calls, 1);
    assert.equal(reloaded, false);
  });

  it('triggers at most one auto-reload on confirmed 404/stale chunk and prevents infinite loops', async () => {
    const storage = createMemoryStorage();
    let reloadCount = 0;
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      querySelector: (sel: string) =>
        sel === 'meta[name="sp-build-id"]' ? { getAttribute: () => 'oldbuild1234' } : null,
    };

    try {
      const mockFetch = async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/build-meta.json')) {
          return new Response(JSON.stringify({ buildId: 'newbuild5678' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (init?.method === 'HEAD') {
          return new Response(null, { status: 404, headers: { 'content-type': 'text/plain' } });
        }
        return new Response('{}', { status: 200 });
      };

      const runFail = () =>
        importChunkWithRecovery(
          async () => {
            throw new TypeError(
              'Failed to fetch dynamically imported module: https://scholarpress.onrender.com/assets/pages-creator-upload-Blivy86e.js'
            );
          },
          {
            moduleName: 'pages-creator-upload',
            maxRetries: 1,
            allowAutoReload: true,
            fetchFn: mockFetch as typeof fetch,
            customStorage: storage,
            sleepFn: async () => {},
            reloadFn: () => {
              reloadCount += 1;
            },
          }
        );

      // First failure detects stale build -> triggers 1 controlled reload
      await assert.rejects(runFail, (err: any) => {
        assert.equal(err.code, 'CHUNK_LOAD_FAILED');
        assert.equal(err.staleBuild, true);
        assert.equal(err.httpStatus, 404);
        assert.ok(!String(err.message).includes('https://'), 'user error must not expose raw URL');
        return true;
      });
      assert.equal(reloadCount, 1);

      // Second failure for same build/route MUST NOT reload again (anti-loop guard)
      await assert.rejects(runFail, (err: any) => {
        assert.equal(err.code, 'CHUNK_LOAD_FAILED');
        assert.equal(err.staleBuild, true);
        return true;
      });
      assert.equal(reloadCount, 1);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('detects accidental text/html fallback on JS asset probe', async () => {
    const res = await probeAssetStatus('/assets/pages-creator-upload-old.js', {
      fetchFn: (async () =>
        new Response(null, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as typeof fetch,
    });
    assert.equal(res.httpStatus, 200);
    assert.equal(res.htmlFallback, true);
  });

  it('enforces cooldown and global cap in reload guard helpers', () => {
    const storage = createMemoryStorage();
    const t0 = 1_000_000;
    assert.equal(canAttemptAutoReload('b1:/creator', t0, storage), true);
    markAutoReloadAttempt('b1:/creator', t0, storage);
    assert.equal(canAttemptAutoReload('b1:/creator', t0 + 10_000, storage), false);
    assert.equal(canAttemptAutoReload('b2:/admin', t0 + 10_000, storage), true);
    markAutoReloadAttempt('b2:/admin', t0 + 10_000, storage);
    // Global cap of 2 reloads within 5 minutes blocks a 3rd reload
    assert.equal(canAttemptAutoReload('b3:/explore', t0 + 20_000, storage), false);
    // After 5-minute window clears, reloading is allowed again
    assert.equal(canAttemptAutoReload('b3:/explore', t0 + 6 * 60_000, storage), true);
    clearAutoReloadGuard(storage);
    assert.equal(canAttemptAutoReload('b1:/creator', t0 + 1_000, storage), true);
  });

  it('debounces manual reloads and returns clear offline message', () => {
    const storage = createMemoryStorage();
    let count = 0;
    assert.equal(
      triggerControlledReload({
        forceManual: true,
        customStorage: storage,
        reloadFn: () => {
          count += 1;
        },
      }),
      true
    );
    assert.equal(
      triggerControlledReload({
        forceManual: true,
        customStorage: storage,
        reloadFn: () => {
          count += 1;
        },
      }),
      false
    );
    assert.equal(count, 1);

    assert.match(getFriendlyChunkErrorMessage({ offline: true }), /offline/i);
    assert.match(getFriendlyChunkErrorMessage({ staleBuild: true }), /newer version/i);
    assert.match(getFriendlyChunkErrorMessage({ httpStatus: 503 }), /temporarily busy/i);
  });
});

describe('Frontend dynamic imports, server caching, and build-validation contracts', () => {
  it('wraps every frontend dynamic import with importChunkWithRecovery', () => {
    const files = [
      'src/main.js',
      'src/js/pages-creator.js',
      'src/js/api.js',
      'src/js/pages-public.js',
      'src/js/pages-reader.js',
      'src/js/firebase.js',
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.resolve(rel), 'utf8');
      assert.ok(src.includes('importChunkWithRecovery'), `${rel} must use importChunkWithRecovery`);
      const lines = src.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.includes('import(') && !line.includes('importChunkWithRecovery')) {
          assert.fail(`Unguarded dynamic import in ${rel}:${i + 1}: ${line.trim()}`);
        }
      }
    }
    const mainSrc = fs.readFileSync(path.resolve('src/main.js'), 'utf8');
    assert.ok(mainSrc.includes('installGlobalChunkErrorHandlers()'));
    assert.ok(mainSrc.includes('wireChunkRecoveryActions('));
    const creatorSrc = fs.readFileSync(path.resolve('src/js/pages-creator.js'), 'utf8');
    assert.ok(creatorSrc.includes('wireChunkRecoveryActions('));
    assert.ok(creatorSrc.includes('renderRecoveryCardHtml('));
  });

  it('enforces safe caching headers, /build-meta.json, and non-HTML 404s in server.ts', () => {
    const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
    assert.ok(serverSrc.includes("app.get('/build-meta.json'"));
    assert.ok(serverSrc.includes('no-store, no-cache, must-revalidate, max-age=0'));
    assert.ok(serverSrc.includes('sendMissingAsset404'));
    assert.ok(serverSrc.includes('js|mjs|css|map'));
    assert.ok(serverSrc.includes('application/javascript; charset=utf-8'));

    const monitoringSrc = fs.readFileSync(path.resolve('src/routes/monitoring.ts'), 'utf8');
    assert.ok(monitoringSrc.includes("monitoringVitalsRouter.post('/chunk-error'"));

    const viteSrc = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
    assert.ok(viteSrc.includes('manifest: true'));
    assert.ok(viteSrc.includes('scholarpress-build-meta'));

    const pkgSrc = fs.readFileSync(path.resolve('package.json'), 'utf8');
    assert.ok(pkgSrc.includes('node scripts/verify-build.mjs'));
  });
});
