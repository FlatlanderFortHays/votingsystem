// POST /fingerprints and GET /fingerprints/flags (spec 1.2, 9.3, 11.7): clear, cross-state
// duplicates flag both sides (THREAT_MODEL S10), idempotent re-send, conflicts, and that only
// states, signing for themselves, are heard. Phase 5a: matching is per registration year (the same
// fp in two years never matches), a re-send with another year is a conflict, and a year after
// federal's current year is 503 year_not_current.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { bytesToB64u, ed25519Keygen, randomBytes } from '@vs/crypto/ledger';
import {
  buildTierApp,
  createBoardStore,
  createPeerClient,
  createPool,
  createTierContext,
  identityFromSecretKey,
  parseServerEnv,
  runMigrations,
  type PeerClient,
  type Pool,
  type TierIdentity,
} from '@vs/server-core';
import {
  calendarYear,
  FingerprintFlagsResponseSchema,
  FingerprintResponseSchema,
  getTier,
  listTiers,
  parseJurisdictionsConfig,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { superuserUrlFor, testDb, underHarness } from '@vs/test-harness/env';
import { createFederalFingerprintExtension } from '../src/extension.js';
import { FEDERAL_MIGRATION_DIRS } from '../src/migrations.js';

function swid(n: number): string {
  return `0000-0000-0000-${String(n).padStart(4, '0')}`;
}

describe('federal fingerprints', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const base = loadJurisdictionsConfig(TEST_CONFIG_PATH);
  const ids = new Map<string, TierIdentity>();
  for (const t of listTiers(base)) {
    ids.set(t.id, identityFromSecretKey(t.id, t.kind, ed25519Keygen().secretKey));
  }
  const raw = structuredClone(base);
  raw.federal.publicKey = ids.get('federal')?.publicKeyB64u ?? null;
  for (const s of raw.states) {
    s.publicKey = ids.get(s.id)?.publicKeyB64u ?? null;
    for (const c of s.counties) c.publicKey = ids.get(c.id)?.publicKeyB64u ?? null;
  }
  const cfg = parseJurisdictionsConfig(raw);
  const identity = (id: string): TierIdentity => {
    const i = ids.get(id);
    if (!i) throw new Error(id);
    return i;
  };

  let app: FastifyInstance;
  let pool: Pool;
  let db: pg.Client;
  let port = 0;
  const as = (tierId: string): PeerClient =>
    createPeerClient({
      identity: identity(tierId),
      peerBaseUrl: () => `http://127.0.0.1:${port}`,
      timeoutMs: 5000,
    });
  let aurora: PeerClient;
  let borealis: PeerClient;

  // Every state's K_states key-check value (the same key everywhere).
  const KEY_CHECK = bytesToB64u(randomBytes(32));
  // Real clock, DEMO_YEAR_ENABLED off: federal's current year is the calendar year.
  const Y = calendarYear(new Date());
  const send = async (
    who: PeerClient,
    body: {
      stateId: string;
      statewideId: string;
      fp: string;
      keyCheck?: string;
      registrationYear?: number;
    },
  ) =>
    who.call('federal', {
      method: 'POST',
      path: '/fingerprints',
      body: { keyCheck: KEY_CHECK, registrationYear: Y, ...body },
      schema: FingerprintResponseSchema,
    });
  const flags = async (who: PeerClient, after = 0, limit = 200) => {
    const r = await who.call('federal', {
      method: 'GET',
      path: `/fingerprints/flags?after=${after}&limit=${limit}`,
      schema: FingerprintFlagsResponseSchema,
    });
    assert.ok(r.ok, JSON.stringify(r));
    return r.body;
  };

  before(async () => {
    const owner = new pg.Client({ connectionString: testDb('federal').owner });
    await owner.connect();
    await owner.query('DROP SCHEMA public CASCADE');
    await owner.query('CREATE SCHEMA public');
    await owner.end();
    const ownerPool = createPool(testDb('federal').owner, 1);
    try {
      await runMigrations(ownerPool, { dirs: FEDERAL_MIGRATION_DIRS });
    } finally {
      await ownerPool.end();
    }
    const env = parseServerEnv({ TIER_ID: 'federal', DATABASE_URL: testDb('federal').app });
    pool = createPool(env.databaseUrl, 3);
    const board = createBoardStore(identity('federal'));
    const tier = getTier(cfg, 'federal');
    const ctx = createTierContext({
      tier,
      jurisdictions: cfg,
      identity: identity('federal'),
      pool,
      board,
      env,
    });
    app = buildTierApp({
      tier,
      jurisdictions: cfg,
      identity: identity('federal'),
      pool,
      board,
      reconciler: null,
      logger: false,
      extensions: [createFederalFingerprintExtension(ctx)],
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    port = (app.server.address() as AddressInfo).port;
    aurora = as('aurora');
    borealis = as('borealis');
    db = new pg.Client({ connectionString: superuserUrlFor(testDb('federal').database) });
    await db.connect();
  });
  after(async () => {
    await app?.close();
    await pool?.end();
    await db?.end();
  });

  it('a new fingerprint is clear and stored with no flag', async () => {
    const fp = bytesToB64u(randomBytes(32));
    const r = await send(aurora, { stateId: 'aurora', statewideId: swid(1), fp });
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(r.body, { statewideId: swid(1), status: 'clear' });
    const { rows } = await db.query('SELECT state_id, status FROM fingerprints');
    assert.deepEqual(rows, [{ state_id: 'aurora', status: 'clear' }]);
    assert.equal((await db.query('SELECT 1 FROM fingerprint_flags')).rows.length, 0);
  });

  it('the same fingerprint in another state flags both registrations', async () => {
    const fp = bytesToB64u(randomBytes(32));
    const a = await send(aurora, { stateId: 'aurora', statewideId: swid(2), fp });
    assert.ok(a.ok && a.body.status === 'clear');
    const b = await send(borealis, { stateId: 'borealis', statewideId: swid(3), fp });
    assert.ok(b.ok, JSON.stringify(b));
    assert.deepEqual(b.body, { statewideId: swid(3), status: 'duplicate' });

    const { rows } = await db.query(
      'SELECT state_id, statewide_id, status FROM fingerprints WHERE statewide_id = ANY($1) ORDER BY state_id',
      [[swid(2), swid(3)]],
    );
    assert.deepEqual(rows, [
      { state_id: 'aurora', statewide_id: swid(2), status: 'duplicate' },
      { state_id: 'borealis', statewide_id: swid(3), status: 'duplicate' },
    ]);
    const auroraFlags = await flags(aurora);
    assert.equal(auroraFlags.stateId, 'aurora');
    assert.deepEqual(
      auroraFlags.flags.map((f) => [f.statewideId, f.matchedStateId]),
      [[swid(2), 'borealis']],
    );
    const borealisFlags = await flags(borealis);
    assert.equal(borealisFlags.stateId, 'borealis');
    assert.deepEqual(
      borealisFlags.flags.map((f) => [f.statewideId, f.matchedStateId]),
      [[swid(3), 'aurora']],
    );

    // A third holder: only the new one and nobody already flagged gets a new flag.
    const c = await send(aurora, { stateId: 'aurora', statewideId: swid(4), fp });
    assert.ok(c.ok && c.body.status === 'duplicate');
    const after = await flags(aurora, auroraFlags.flags[0]?.id ?? 0);
    assert.deepEqual(
      after.flags.map((f) => [f.statewideId, f.matchedStateId]),
      [[swid(4), 'borealis']],
    );
    assert.equal((await flags(borealis, borealisFlags.flags[0]?.id ?? 0)).flags.length, 0);
  });

  it('pins the K_states key check: a state with another K_states is refused, not answered clear', async () => {
    const pinned = await db.query('SELECT key_check, pinned_by_state_id FROM states_key_check');
    assert.equal(pinned.rows.length, 1);
    assert.equal(bytesToB64u(Uint8Array.from(pinned.rows[0].key_check)), KEY_CHECK);
    assert.equal(pinned.rows[0].pinned_by_state_id, 'aurora');

    const fp = bytesToB64u(randomBytes(32));
    const other = await send(borealis, {
      stateId: 'borealis',
      statewideId: swid(20),
      fp,
      keyCheck: bytesToB64u(randomBytes(32)),
    });
    assert.ok(!other.ok);
    assert.equal(other.status, 409);
    assert.equal(other.errorCode, 'states_key_mismatch');
    const stored = await db.query('SELECT 1 FROM fingerprints WHERE statewide_id = $1', [swid(20)]);
    assert.equal(stored.rows.length, 0);
    // The pin is unchanged and the right key still works.
    assert.equal((await db.query('SELECT 1 FROM states_key_check')).rows.length, 1);
    const ok = await send(borealis, { stateId: 'borealis', statewideId: swid(20), fp });
    assert.ok(ok.ok, JSON.stringify(ok));
  });

  it('a re-send is idempotent; a different fp for the same id is a conflict', async () => {
    const fp = bytesToB64u(randomBytes(32));
    const first = await send(aurora, { stateId: 'aurora', statewideId: swid(5), fp });
    const again = await send(aurora, { stateId: 'aurora', statewideId: swid(5), fp });
    assert.ok(first.ok && again.ok);
    assert.deepEqual(again.body, first.body);
    const malformed = await send(aurora, { stateId: 'aurora', statewideId: swid(5), fp: 'x' });
    assert.ok(!malformed.ok);
    assert.equal(malformed.errorCode, 'bad_request');
    const conflict = await send(aurora, {
      stateId: 'aurora',
      statewideId: swid(5),
      fp: bytesToB64u(randomBytes(32)),
    });
    assert.ok(!conflict.ok);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.errorCode, 'fingerprint_conflict');
    const { rows } = await db.query(
      'SELECT count(*) AS n FROM fingerprints WHERE statewide_id = $1',
      [swid(5)],
    );
    assert.equal(Number(rows[0].n), 1);
  });

  it('a state may only send fingerprints for itself; counties are refused', async () => {
    const fp = bytesToB64u(randomBytes(32));
    const mismatch = await send(aurora, { stateId: 'borealis', statewideId: swid(6), fp });
    assert.ok(!mismatch.ok);
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.errorCode, 'state_mismatch');

    const pine = as('pine');
    const fromCounty = await send(pine, { stateId: 'aurora', statewideId: swid(7), fp });
    assert.ok(!fromCounty.ok);
    assert.equal(fromCounty.status, 401);
    assert.equal(fromCounty.errorCode, 'bad_tier_signature');
    const countyFlags = await pine.call('federal', {
      method: 'GET',
      path: '/fingerprints/flags',
      schema: FingerprintFlagsResponseSchema,
    });
    assert.ok(!countyFlags.ok);
    assert.equal(countyFlags.status, 401);

    const unsigned = await fetch(`http://127.0.0.1:${port}/fingerprints`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        stateId: 'aurora',
        statewideId: swid(8),
        fp,
        keyCheck: KEY_CHECK,
        registrationYear: Y,
      }),
    });
    assert.equal(unsigned.status, 401);
    const { rows } = await db.query('SELECT 1 FROM fingerprints WHERE statewide_id = ANY($1)', [
      [swid(6), swid(7), swid(8)],
    ]);
    assert.equal(rows.length, 0);
  });

  it('flags page in id order and each state sees only its own', async () => {
    const all = await flags(aurora);
    assert.ok(all.flags.length >= 2);
    const ids2 = all.flags.map((f) => f.id);
    assert.deepEqual(
      ids2,
      [...ids2].sort((x, y) => x - y),
    );
    const page = await flags(aurora, 0, 1);
    assert.deepEqual(
      page.flags.map((f) => f.id),
      ids2.slice(0, 1),
    );
    const { rows } = await db.query<{ state_id: string }>(
      'SELECT DISTINCT state_id FROM fingerprint_flags ORDER BY state_id',
    );
    assert.deepEqual(
      rows.map((r) => r.state_id),
      ['aurora', 'borealis'],
    );
    assert.ok((await flags(borealis)).flags.every((f) => !ids2.includes(f.id)));
  });

  // ---- Phase 5a: per registration year ----

  it('the same fp in two different years never matches: both clear, no flag', async () => {
    const fp = bytesToB64u(randomBytes(32));
    const flagsBefore = (await db.query('SELECT 1 FROM fingerprint_flags')).rows.length;
    const a = await send(aurora, {
      stateId: 'aurora',
      statewideId: swid(30),
      fp,
      registrationYear: Y - 1,
    });
    assert.ok(a.ok, JSON.stringify(a));
    assert.equal(a.body.status, 'clear');
    const b = await send(borealis, { stateId: 'borealis', statewideId: swid(31), fp });
    assert.ok(b.ok, JSON.stringify(b));
    assert.equal(b.body.status, 'clear');
    const { rows } = await db.query<{ statewide_id: string; registration_year: number }>(
      `SELECT statewide_id, registration_year FROM fingerprints
        WHERE statewide_id = ANY($1) ORDER BY statewide_id`,
      [[swid(30), swid(31)]],
    );
    assert.deepEqual(
      rows.map((r) => [r.statewide_id, r.registration_year]),
      [
        [swid(30), Y - 1],
        [swid(31), Y],
      ],
    );
    assert.equal((await db.query('SELECT 1 FROM fingerprint_flags')).rows.length, flagsBefore);
    // Within one year the same fp in two states is still a duplicate (S10).
    const c = await send(aurora, { stateId: 'aurora', statewideId: swid(32), fp });
    assert.ok(c.ok, JSON.stringify(c));
    assert.equal(c.body.status, 'duplicate');
  });

  it('a re-send with another year is a conflict; nothing changes', async () => {
    const fp = bytesToB64u(randomBytes(32));
    const first = await send(aurora, { stateId: 'aurora', statewideId: swid(33), fp });
    assert.ok(first.ok);
    const other = await send(aurora, {
      stateId: 'aurora',
      statewideId: swid(33),
      fp,
      registrationYear: Y - 1,
    });
    assert.ok(!other.ok);
    assert.equal(other.status, 409);
    assert.equal(other.errorCode, 'fingerprint_conflict');
    const { rows } = await db.query<{ registration_year: number }>(
      'SELECT registration_year FROM fingerprints WHERE statewide_id = $1',
      [swid(33)],
    );
    assert.deepEqual(
      rows.map((r) => r.registration_year),
      [Y],
    );
  });

  it('a year after federal current year is 503 year_not_current (retryable); a past year is fine', async () => {
    const fp = bytesToB64u(randomBytes(32));
    const future = await send(aurora, {
      stateId: 'aurora',
      statewideId: swid(34),
      fp,
      registrationYear: Y + 1,
    });
    assert.ok(!future.ok);
    assert.equal(future.status, 503);
    assert.equal(future.errorCode, 'year_not_current');
    assert.equal(
      (await db.query('SELECT 1 FROM fingerprints WHERE statewide_id = $1', [swid(34)])).rows
        .length,
      0,
    );
    const past = await send(aurora, {
      stateId: 'aurora',
      statewideId: swid(34),
      fp,
      registrationYear: Y - 3,
    });
    assert.ok(past.ok, JSON.stringify(past));
    assert.equal(past.body.status, 'clear');
  });
});
