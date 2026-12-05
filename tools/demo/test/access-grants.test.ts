// demoAccessGrants (hosting spec 2.9, 4.4): the demo's "Become a registrar / election admin" grant
// callback against real tier-bound databases (the harness's throwaway county and federal test
// databases). Each call creates a NEW principal with a one-time bootstrap code that expires in 15
// minutes; a tier without a database URL is refused, and no error text carries a database URL.
// The codes are stored under each tier's keyed hash (DESIGN 6): the grants load the tier's key
// from keysDir (here fresh keys for a temp copy of the test config) and a key that does not match
// the config is refused.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { generateMissingKeys } from '@vs/keys';
import {
  bindDatabaseToTier,
  COMMON_MIGRATIONS_DIR,
  createPool,
  loadTierIdentity,
  runMigrations,
} from '@vs/server-core';
import {
  EnrollmentCodeSchema,
  UuidSchema,
  envSuffix,
  getTier,
  parseEnrollmentCode,
  type JurisdictionsConfig,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { testDb, underHarness, type TestDbKind } from '@vs/test-harness/env';
import { demoAccessGrants } from '../src/database.js';

const FIFTEEN_MIN = 15 * 60_000;

/** A copy of the test config with fresh tier keys in `dir`/keys (as the e2e harness makes them). */
async function freshKeys(dir: string): Promise<{ cfg: JurisdictionsConfig; keysDir: string }> {
  const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, 'utf8')) as {
    federal: { publicKey: string | null };
    states: { publicKey: string | null; counties: { publicKey: string | null }[] }[];
  };
  for (const e of [raw.federal, ...raw.states.flatMap((st) => [st, ...st.counties])]) {
    e.publicKey = null;
  }
  const configPath = join(dir, 'jurisdictions.json');
  await writeFile(configPath, JSON.stringify(raw, null, 2) + '\n');
  const keysDir = join(dir, 'keys');
  await generateMissingKeys({ configPath, keysDir });
  return { cfg: loadJurisdictionsConfig(configPath), keysDir };
}

async function freshBound(kind: TestDbKind, tierId: string): Promise<void> {
  const client = new pg.Client({ connectionString: testDb(kind).owner });
  await client.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
  const owner = createPool(testDb(kind).owner, 1);
  try {
    await runMigrations(owner, { dirs: [COMMON_MIGRATIONS_DIR] });
  } finally {
    await owner.end();
  }
  const app = createPool(testDb(kind).app, 1);
  try {
    await bindDatabaseToTier(app, tierId, kind);
  } finally {
    await app.end();
  }
}

describe('demoAccessGrants', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let roles: (kind: TestDbKind) => Promise<string[]>;
  let tmp: string;
  let cfg: JurisdictionsConfig;
  let keysDir: string;

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-grants-'));
    ({ cfg, keysDir } = await freshKeys(tmp));
    await freshBound('county', 'pine');
    await freshBound('federal', cfg.federal.id);
    roles = async (kind) => {
      const client = new pg.Client({ connectionString: testDb(kind).owner });
      await client.connect();
      try {
        const { rows } = await client.query<{ role: string }>(
          'SELECT role FROM principals ORDER BY created_at',
        );
        return rows.map((r) => r.role);
      } finally {
        await client.end();
      }
    };
  });
  after(async () => {
    // Leave the shared test databases empty for the next file.
    await freshBound('county', 'pine');
    await freshBound('federal', cfg.federal.id);
    await rm(tmp, { recursive: true, force: true });
  });

  const urls = (): Record<string, string> => ({
    [`DATABASE_URL_${envSuffix('pine')}`]: testDb('county').app,
    [`DATABASE_URL_${envSuffix(cfg.federal.id)}`]: testDb('federal').app,
  });

  it('every registrar grant is a new principal with its own one-time code', async () => {
    const access = demoAccessGrants(cfg, urls(), { keysDir });
    const t0 = Date.now();
    const a = await access.registrar('pine');
    const b = await access.registrar('pine');
    for (const g of [a, b]) {
      assert.ok(UuidSchema.safeParse(g.principalId).success, g.principalId);
      assert.ok(EnrollmentCodeSchema.safeParse(g.code).success);
      const left = g.expiresAt.getTime() - t0;
      assert.ok(left > FIFTEEN_MIN - 60_000 && left <= FIFTEEN_MIN + 60_000, String(left));
    }
    assert.notEqual(a.principalId, b.principalId);
    assert.notEqual(a.code, b.code);
    assert.deepEqual(await roles('county'), ['registrar', 'registrar']);
  });

  it('an admin grant is a new federal admin', async () => {
    const access = demoAccessGrants(cfg, urls(), { keysDir });
    const g = await access.admin();
    assert.ok(UuidSchema.safeParse(g.principalId).success);
    assert.ok(EnrollmentCodeSchema.safeParse(g.code).success);
    assert.deepEqual(await roles('federal'), ['admin']);
  });

  it('a county without a database URL is refused; no error names a URL', async () => {
    const access = demoAccessGrants(cfg, urls(), { keysDir });
    await assert.rejects(access.registrar('cedar'), /no database for tier cedar/);
    const broken = demoAccessGrants(
      cfg,
      { [`DATABASE_URL_${envSuffix('pine')}`]: 'postgres://nobody:pw@127.0.0.1:1/nowhere' },
      { keysDir },
    );
    await assert.rejects(access.registrar('cedar'), (e: Error) => !e.message.includes('postgres'));
    await assert.rejects(broken.admin(), /no database for tier/);
  });

  it('a code is stored under the tier key (v2), never the unkeyed v1 hash', async () => {
    const access = demoAccessGrants(cfg, urls(), { keysDir });
    const g = await access.registrar('pine');
    const pine = await loadTierIdentity({
      tierId: 'pine',
      kind: 'county',
      keysDir,
      envSecretKey: null,
      expectedPublicKey: getTier(cfg, 'pine').publicKey,
    });
    const canonical = parseEnrollmentCode(g.code);
    assert.ok(canonical !== null);
    const client = new pg.Client({ connectionString: testDb('county').owner });
    await client.connect();
    try {
      const { rows } = await client.query<{ code_hash: Buffer; code_hash_version: number }>(
        'SELECT code_hash, code_hash_version FROM enrollment_codes WHERE principal_id = $1',
        [g.principalId],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.code_hash_version, 2);
      assert.deepEqual(
        Uint8Array.from(rows[0]?.code_hash ?? []),
        pine.enrollmentCodeHash(canonical),
      );
    } finally {
      await client.end();
    }
  });

  it('a keys dir whose key does not match the config is refused (no principal created)', async () => {
    const other = await mkdtemp(join(tmpdir(), 'vs-grants-other-'));
    try {
      const { keysDir: otherKeys } = await freshKeys(other);
      const registrars = (await roles('county')).length;
      const access = demoAccessGrants(cfg, urls(), { keysDir: otherKeys });
      await assert.rejects(access.registrar('pine'), /does not match the publicKey in the config/);
      assert.equal((await roles('county')).length, registrars);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});
