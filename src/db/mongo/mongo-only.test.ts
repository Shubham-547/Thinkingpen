import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { assertMongoOnlyBackendConfig, getAllBackendModes } from './mode.ts';
import { buildPublicHealthReport } from './repositories/monitoring.ts';
import { isMongoAuthUnavailableError } from './repositories/auth.ts';
import { MongoConfigError } from './config.ts';
import { getViewFlushBackendMode } from '../../lib/jobs.ts';
import { isLoadTestMailMockEnabled } from '../../lib/mailer.ts';

describe('Phase B Step 2 — Strict MongoDB-Only Architecture', () => {
  it('throws when DB_BACKEND is missing, blank, invalid, or set to postgres', () => {
    assert.throws(() => assertMongoOnlyBackendConfig({}), /DB_BACKEND is required/);
    assert.throws(() => assertMongoOnlyBackendConfig({ DB_BACKEND: '   ' }), /DB_BACKEND is required/);
    assert.throws(() => assertMongoOnlyBackendConfig({ DB_BACKEND: 'postgres' }), /unsupported/i);
    assert.throws(() => assertMongoOnlyBackendConfig({ DB_BACKEND: 'postgresql' }), /unsupported/i);
    assert.throws(() => assertMongoOnlyBackendConfig({ DB_BACKEND: 'sqlite' }), /unsupported/i);
  });

  it('rejects any split DB_*_BACKEND override set to postgres or invalid value', () => {
    const splitKeys = [
      'DB_AUTH_BACKEND',
      'DB_CATALOG_BACKEND',
      'DB_CONTENT_BACKEND',
      'DB_SEARCH_BACKEND',
      'DB_COMMUNITY_BACKEND',
      'DB_ADMIN_BACKEND',
      'DB_FINANCE_BACKEND',
      'DB_ANALYTICS_BACKEND',
      'DB_DISCOVERY_BACKEND',
      'DB_MONITORING_BACKEND',
    ] as const;

    for (const key of splitKeys) {
      assert.throws(
        () => assertMongoOnlyBackendConfig({ DB_BACKEND: 'mongodb', [key]: 'postgres' }),
        new RegExp(`${key}.*unsupported`, 'i'),
        `${key}=postgres must be rejected`
      );
      assert.throws(
        () => assertMongoOnlyBackendConfig({ DB_BACKEND: 'mongodb', [key]: 'bogus' }),
        new RegExp(`${key}.*unsupported`, 'i'),
        `${key}=bogus must be rejected`
      );
      assert.deepEqual(assertMongoOnlyBackendConfig({ DB_BACKEND: 'mongodb', [key]: 'mongodb' }), {
        dbBackend: 'mongodb',
      });
    }
  });

  it('resolves all 10 modules strictly to mongodb when DB_BACKEND=mongodb', () => {
    const modes = getAllBackendModes({ DB_BACKEND: 'mongodb' });
    assert.deepEqual(modes, {
      auth: 'mongodb',
      catalog: 'mongodb',
      content: 'mongodb',
      search: 'mongodb',
      community: 'mongodb',
      admin: 'mongodb',
      finance: 'mongodb',
      analytics: 'mongodb',
      discovery: 'mongodb',
      monitoring: 'mongodb',
    });
    assert.deepEqual(getViewFlushBackendMode(), {
      contentViewsBackend: 'mongodb',
      viewEventsBackend: 'mongodb',
    });
  });

  it('confirms PostgreSQL/Drizzle files, dependencies, and Render/env config references are removed', () => {
    for (const removedPath of [
      'src/db/schema.ts',
      'src/db/index.ts',
      'src/db/bootstrap.ts',
      'src/db/drizzle.config.ts',
    ]) {
      assert.equal(fs.existsSync(removedPath), false, `${removedPath} must be deleted`);
    }

    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    for (const banned of ['pg', '@types/pg', 'drizzle-orm', 'drizzle-kit']) {
      assert.equal(pkg.dependencies?.[banned], undefined, `${banned} must not be in dependencies`);
      assert.equal(pkg.devDependencies?.[banned], undefined, `${banned} must not be in devDependencies`);
    }
    const scriptKeys = Object.keys(pkg.scripts || {});
    assert.equal(
      scriptKeys.some((k) => k.startsWith('migration:')),
      false,
      'legacy migration:* scripts must be removed'
    );

    const renderYaml = fs.readFileSync('render.yaml', 'utf8');
    assert.equal(renderYaml.includes('drizzle-kit'), false);
    assert.equal(renderYaml.includes('DATABASE_URL'), false);
    assert.equal(renderYaml.includes('PG_POOL_MAX'), false);
    assert.equal(renderYaml.includes('scholarpress-db'), false);
    assert.ok(renderYaml.includes('DB_BACKEND'));
    assert.ok(renderYaml.includes('MONGODB_URI'));

    const envExample = fs.readFileSync('.env.example', 'utf8');
    assert.equal(envExample.includes('DATABASE_URL'), false);
    assert.equal(envExample.includes('PG_POOL_MAX'), false);
    assert.equal(envExample.includes('MIGRATION_SOURCE_PG_URL'), false);
    assert.equal(envExample.includes('SQL_HOST'), false);
    assert.ok(envExample.includes('DB_BACKEND="mongodb"'));
  });

  it('confirms zero runtime source imports of pg, drizzle-orm, or removed PG files', () => {
    const runtimeFiles = [
      'server.ts',
      'src/middleware/auth.ts',
      'src/lib/settings.ts',
      'src/lib/db-errors.ts',
      'src/lib/mailer.ts',
      'src/lib/likes-helper.ts',
      'src/lib/identity.ts',
      'src/lib/jobs.ts',
      'src/lib/media.ts',
      'src/lib/embeddings.ts',
      'src/lib/payments.ts',
      'src/lib/search-engine.ts',
      'src/lib/creator-analytics.ts',
      'src/lib/monitoring.ts',
      'src/routes/auth.ts',
      'src/routes/catalog.ts',
      'src/routes/creator.ts',
      'src/routes/admin.ts',
      'src/routes/payments.ts',
      'src/routes/search.ts',
      'src/routes/community.ts',
      'src/routes/monitoring.ts',
      'src/db/mongo/startup.ts',
    ];
    for (const file of runtimeFiles) {
      const src = fs.readFileSync(file, 'utf8');
      assert.equal(src.includes('drizzle-orm'), false, `${file} references drizzle-orm`);
      assert.equal(src.includes('drizzle-kit'), false, `${file} references drizzle-kit`);
      assert.equal(/from\s+['"]pg['"]/.test(src), false, `${file} imports pg`);
      assert.equal(/db\/(index|schema|bootstrap|drizzle\.config)/.test(src), false, `${file} references removed PG file`);
    }
  });

  it('fails cleanly with 503 degradation on MongoDB outage with no PostgreSQL fallback', () => {
    const down = buildPublicHealthReport({
      checkDb: true,
      uptimeSec: 5,
      requestId: 'outage-test',
      mongoProbe: { reachable: false, latencyMs: 500 },
    });
    assert.equal(down.httpStatus, 503);
    assert.equal(down.body.ok, false);
    assert.equal(down.body.status, 'degraded');
    assert.equal(down.body.db?.engine, 'mongodb');
    assert.equal(down.body.db?.mongoOk, false);
    assert.equal(isMongoAuthUnavailableError(new MongoConfigError('NOT_CONNECTED', 'Mongo down')), true);
  });

  it('preserves bootstrap-admin SUPER_ADMIN guard and production mail-mock safety guard', () => {
    const authSrc = fs.readFileSync('src/routes/auth.ts', 'utf8');
    const idx = authSrc.indexOf("router.post('/bootstrap-admin'");
    assert.ok(idx > -1);
    const slice = authSrc.slice(idx, idx + 1200);
    assert.ok(slice.includes('isSuperAdminEmail(req.user!.email)'));
    assert.ok(slice.includes('bootstrapAdminAccountMongo('));

    assert.equal(
      isLoadTestMailMockEnabled({
        ENABLE_LOAD_TEST_MAIL_MOCK: '1',
        OTP_TEST_MODE: 'mock',
        NODE_ENV: 'production',
        MONITORING_ENV: 'production',
      }),
      false
    );
  });

  it('validates positive integer IDs in admin PATCH/DELETE user and GET history detail routes', () => {
    const adminSrc = fs.readFileSync('src/routes/admin.ts', 'utf8');
    for (const marker of [
      "router.patch('/users/:id'",
      "router.delete('/users/:id'",
      "router.get('/history/:id'",
    ]) {
      const idx = adminSrc.indexOf(marker);
      assert.ok(idx > -1, `${marker} must exist`);
      const slice = adminSrc.slice(idx, idx + 320);
      assert.match(
        slice,
        /if\s*\(!Number\.isInteger\((targetId|id)\)\s*\|\|\s*\1\s*<=\s*0\)\s*\{/,
        `${marker} must reject zero and negative integer IDs with 400`
      );
    }
  });
});
