import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { z } from 'zod';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import { getTier, webSettings } from '@vs/shared';
import { testDb, underHarness } from '@vs/test-harness/env';
import {
  buildTierApp,
  COMMON_MIGRATIONS_DIR,
  createBoardStore,
  createPool,
  createTierContext,
  parseServerEnv,
  runTierService,
  type TierContext,
  type TierExtension,
  type TierExtensionFactory,
} from '../src/index.js';
import { resetSchema } from './helpers/db.js';
import { randomIdentity, repoConfig, withPublicKeys } from './helpers/fixtures.js';

const cfg = repoConfig();
const tier = getTier(cfg, 'pine');
const identity = randomIdentity('pine', 'county');
const board = createBoardStore(identity);
const env = parseServerEnv({
  TIER_ID: 'pine',
  DATABASE_URL: 'postgres://app:pw@127.0.0.1:1/vote_test_county',
});

describe('createTierContext', () => {
  // A pool that is never used: pg connects lazily.
  const pool = createPool(env.databaseUrl, 1);
  after(async () => {
    await pool.end();
  });

  it('fills the defaults', async () => {
    const before = Date.now();
    const ctx = createTierContext({ tier, jurisdictions: cfg, identity, pool, board, env });
    assert.equal(ctx.tier, tier);
    assert.equal(ctx.identity, identity);
    assert.deepEqual(ctx.rawEnv, {});
    assert.deepEqual(ctx.web, webSettings(cfg, 'dev'));
    assert.throws(() => ctx.peerBaseUrl('aurora'), /no URL for peer aurora/);
    const now = ctx.now().getTime();
    assert.ok(now >= before && now <= Date.now());
    ctx.log('info', 'nothing happens');
    // The default peer URL lookup throws, so a call fails as a network error and never throws.
    const r = await ctx.peers.call('aurora', { method: 'GET', path: '/x', schema: z.unknown() });
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.kind, 'network');
  });

  it('uses the given clock, log, raw env, peer URLs and web mode', () => {
    const logs: string[] = [];
    const fixed = new Date('2026-12-01T00:00:00.000Z');
    const prodEnv = { ...env, webMode: 'production' as const };
    const ctx = createTierContext({
      tier,
      jurisdictions: cfg,
      identity,
      pool,
      board,
      env: prodEnv,
      rawEnv: { FOO: 'bar' },
      peerBaseUrl: (id) => `http://127.0.0.1:9/${id}`,
      now: () => fixed,
      log: (level, message) => logs.push(`${level}:${message}`),
    });
    assert.equal(ctx.now(), fixed);
    assert.equal(ctx.rawEnv.FOO, 'bar');
    assert.equal(ctx.peerBaseUrl('aurora'), 'http://127.0.0.1:9/aurora');
    assert.deepEqual(ctx.web, webSettings(cfg, 'production'));
    ctx.log('warn', 'hello');
    assert.deepEqual(logs, ['warn:hello']);
  });
});

describe('buildTierApp extensions', () => {
  it('registers every extension after the core routes', async () => {
    const pool = createPool(env.databaseUrl, 1);
    const order: string[] = [];
    const ext = (name: string): TierExtension => ({
      name,
      register(app) {
        order.push(name);
        app.get(`/ext/${name}`, async () => ({ name }));
      },
    });
    const app = buildTierApp({
      tier,
      jurisdictions: cfg,
      identity,
      pool,
      board,
      reconciler: null,
      logger: false,
      extensions: [ext('a'), ext('b')],
    });
    try {
      await app.ready();
      assert.deepEqual(order, ['a', 'b']);
      const res = await app.inject({ method: 'GET', url: '/ext/b' });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { name: 'b' });
    } finally {
      await app.close();
      await pool.end();
    }
  });
});

describe(
  'runTierService with extensions',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let tmp: string;
    let baseEnv: NodeJS.ProcessEnv;
    const pineKey = ed25519Keygen();

    before(async () => {
      tmp = await mkdtemp(join(tmpdir(), 'vs-ext-'));
      const keysDir = join(tmp, 'keys');
      await mkdir(keysDir, { recursive: true });
      await writeFile(
        join(keysDir, 'pine.key'),
        JSON.stringify({
          format: 'vs-tier-key/v1',
          tierId: 'pine',
          algorithm: 'Ed25519',
          secretKey: bytesToB64u(pineKey.secretKey),
          publicKey: bytesToB64u(pineKey.publicKey),
          createdAt: '2026-11-30T00:00:00.000Z',
        }) + '\n',
        { mode: 0o600 },
      );
      const configPath = join(tmp, 'jurisdictions.json');
      const c = withPublicKeys(repoConfig(), { pine: bytesToB64u(pineKey.publicKey), cedar: null });
      await writeFile(configPath, JSON.stringify(c, null, 2) + '\n');
      baseEnv = {
        TIER_ID: 'pine',
        PORT: '0',
        DATABASE_URL: testDb('county').app,
        MIGRATION_DATABASE_URL: testDb('county').owner,
        VS_CONFIG_PATH: configPath,
        VS_KEYS_DIR: keysDir,
        RECONCILE_ENABLED: 'false',
        LOG_LEVEL: 'silent',
        EXTRA_SETTING: 'visible-to-extensions',
      };
      await resetSchema('county');
    });
    after(async () => {
      await rm(tmp, { recursive: true, force: true });
    });

    it('runs the hook, builds, starts and stops extensions in order', async () => {
      const events: string[] = [];
      let seenCtx: TierContext | null = null;
      const fixed = new Date('2026-12-01T00:00:00.000Z');
      const make =
        (name: string): TierExtensionFactory =>
        (ctx) => {
          seenCtx = ctx;
          events.push(`factory:${name}`);
          const ext: TierExtension = {
            name,
            register: (app) => {
              events.push(`register:${name}`);
              app.get(`/ext/${name}`, async () => ({ name, now: ctx.now().toISOString() }));
            },
            start: () => events.push(`start:${name}`),
            stop: async () => {
              events.push(`stop:${name}`);
            },
          };
          return name === 'b' ? [ext] : ext;
        };
      const handle = await runTierService('county', {
        migrationsDirs: [COMMON_MIGRATIONS_DIR],
        env: baseEnv,
        now: () => fixed,
        afterMigrations: async (ownerPool, ctx) => {
          const { rows } = await ownerPool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM schema_migrations',
          );
          events.push(`hook:${ctx.tier.id}:${rows[0]?.n}`);
        },
        extensions: [make('a'), async (ctx) => make('b')(ctx)],
      });
      try {
        assert.deepEqual(
          handle.extensions.map((e) => e.name),
          ['a', 'b'],
        );
        const res = await fetch(`http://127.0.0.1:${handle.port}/ext/a`);
        assert.deepEqual(await res.json(), { name: 'a', now: fixed.toISOString() });
        const ctx = seenCtx as TierContext | null;
        assert.ok(ctx !== null);
        assert.equal(ctx.rawEnv.EXTRA_SETTING, 'visible-to-extensions');
        assert.equal(ctx.tier.id, 'pine');
        assert.match(ctx.peerBaseUrl('aurora'), /^http:\/\/127\.0\.0\.1:\d+$/);
      } finally {
        await handle.close();
      }
      assert.deepEqual(events, [
        'hook:pine:10', // the common migrations 0001-0010
        'factory:a',
        'factory:b',
        'register:a',
        'register:b',
        'start:a',
        'start:b',
        'stop:b',
        'stop:a',
      ]);
    });

    it('skips the hook without MIGRATION_DATABASE_URL', async () => {
      let ran = false;
      const handle = await runTierService('county', {
        migrationsDirs: [COMMON_MIGRATIONS_DIR],
        env: { ...baseEnv, MIGRATION_DATABASE_URL: '' },
        afterMigrations: async () => {
          ran = true;
        },
      });
      await handle.close();
      assert.equal(ran, false);
    });

    it('a failing factory closes everything (the tier starts again afterwards)', async () => {
      await assert.rejects(
        runTierService('county', {
          migrationsDirs: [COMMON_MIGRATIONS_DIR],
          env: baseEnv,
          extensions: [
            () => {
              throw new Error('factory exploded');
            },
          ],
        }),
        /factory exploded/,
      );
      const handle = await runTierService('county', {
        migrationsDirs: [COMMON_MIGRATIONS_DIR],
        env: { ...baseEnv, DB_POOL_MAX: '4' },
      });
      await handle.close();
    });
  },
);
