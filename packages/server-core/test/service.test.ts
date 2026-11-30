import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import { HealthSchema, ReconcileStatusSchema } from '@vs/shared';
import { testDb, underHarness } from '@vs/test-harness/env';
import { COMMON_MIGRATIONS_DIR, runTierService } from '../src/index.js';
import { resetSchema } from './helpers/db.js';
import { repoConfig, withPublicKeys } from './helpers/fixtures.js';

describe('runTierService', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let tmp: string;
  let env: NodeJS.ProcessEnv;
  const pineKey = ed25519Keygen();

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-service-'));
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
    const cfg = withPublicKeys(repoConfig(), { pine: bytesToB64u(pineKey.publicKey), cedar: null });
    const configPath = join(tmp, 'jurisdictions.json');
    await writeFile(configPath, JSON.stringify(cfg, null, 2) + '\n');
    env = {
      TIER_ID: 'pine',
      PORT: '0',
      DATABASE_URL: testDb('county').app,
      MIGRATION_DATABASE_URL: testDb('county').owner,
      VS_CONFIG_PATH: configPath,
      VS_KEYS_DIR: keysDir,
      RECONCILE_ENABLED: 'false',
      LOG_LEVEL: 'silent',
    };
    // The service itself runs the migrations.
    await resetSchema('county');
  });
  after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  const start = (kind: 'county' | 'state', overrides: NodeJS.ProcessEnv = {}) =>
    runTierService(kind, {
      migrationsDirs: [COMMON_MIGRATIONS_DIR],
      env: { ...env, ...overrides },
    });

  it('starts, migrates, binds the database and serves /health', async () => {
    const handle = await start('county');
    try {
      assert.ok(handle.port > 0);
      assert.equal(handle.reconciler, null);
      const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(HealthSchema.parse(await res.json()), {
        status: 'ok',
        tier: 'pine',
        kind: 'county',
        db: 'ok',
        boardSeq: 0,
      });
      const status = await fetch(`http://127.0.0.1:${handle.port}/reconcile/status`);
      assert.deepEqual(ReconcileStatusSchema.parse(await status.json()), {
        tier: 'pine',
        pairs: [],
      });
    } finally {
      await handle.close();
      await handle.close(); // idempotent
    }
    const client = new pg.Client({ connectionString: testDb('county').app });
    await client.connect();
    try {
      const { rows } = await client.query('SELECT tier_id, tier_kind FROM tier_info');
      assert.deepEqual(rows, [{ tier_id: 'pine', tier_kind: 'county' }]);
      const migrations = await client
        .query('SELECT count(*)::int AS n FROM schema_migrations')
        .catch(() => null);
      // schema_migrations is owner-only; the app role cannot read it.
      assert.equal(migrations, null);
    } finally {
      await client.end();
    }
  });

  it('refuses to start a county tier as a state service', async () => {
    await assert.rejects(start('state'), /"pine" is a county tier, not a state tier/);
  });

  it('refuses a database already bound to another tier', async () => {
    const cedarKey = bytesToB64u(ed25519Keygen().secretKey);
    await assert.rejects(
      start('county', { TIER_ID: 'cedar', TIER_SIGNING_KEY: cedarKey }),
      /database is bound to county:pine, refusing to start as county:cedar/,
    );
  });

  it('refuses public peer mode without peer URLs', async () => {
    await assert.rejects(start('county', { VS_PEER_MODE: 'public' }), /has no publicUrl/);
  });

  it('refuses a signing key that does not match the config', async () => {
    await assert.rejects(
      start('county', { TIER_SIGNING_KEY: bytesToB64u(ed25519Keygen().secretKey) }),
      /does not match the publicKey in the config/,
    );
  });

  it('starts again after the failures (no leaked connections)', async () => {
    // The app role's CONNECTION LIMIT is 4; leaked pools from the failed starts would exhaust it.
    const handle = await start('county', { DB_POOL_MAX: '4' });
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => fetch(`http://127.0.0.1:${handle.port}/board/head`)),
      );
      for (const r of results) assert.equal(r.status, 200);
    } finally {
      await handle.close();
    }
  });
});
