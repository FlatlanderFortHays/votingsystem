// POST /roster at federal (DESIGN 10.1 item 3; spec 4.9): any county (federal holds them all),
// tier-signed, pushing its own signed roster_entry with exactly one valid COSE key; accepted while
// federal holds the manifest (KEY_CEREMONY or OPEN), refused before (503) and after close (409);
// idempotent for repeated and stale entries; alias and credential conflicts across states.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { generateTrusteeKey } from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  electionRecordHash,
  manifestHash,
  signElectionRecord,
  signManifest,
} from '@vs/crypto/election';
import {
  bytesToB64u,
  computeEntryHash,
  ed25519Keygen,
  randomBytes,
  SIG_TAGS,
} from '@vs/crypto/ledger';
import {
  buildTierApp,
  createBoardStore,
  createPool,
  createTierContext,
  identityFromSecretKey,
  parseServerEnv,
  runMigrations,
  signRequest,
  withTransaction,
  type Pool,
  type TierIdentity,
} from '@vs/server-core';
import {
  applyElectionRecord,
  ELECTION_LOCK_KEY,
  storeElectionManifest,
} from '@vs/server-core/lifecycle';
import { createVotingExtension } from '@vs/server-core/voting';
import {
  getTier,
  listTiers,
  listTrustees,
  parseJurisdictionsConfig,
  nextElectionState,
  RosterPageSchema,
  RosterPushResponseSchema,
  stateRequiresManifest,
  type ElectionState,
  type JurisdictionsConfig,
  type RosterEntryWire,
  type SignedElectionRecord,
  type SignedManifest,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { testDb, underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import pg from 'pg';
import { FEDERAL_MIGRATION_DIRS } from '../src/migrations.js';

const RECEIVER = 'federal';

/** A random signing identity for every tier, and the repo config with those public keys. */
function testIdentities(): { cfg: JurisdictionsConfig; identities: Map<string, TierIdentity> } {
  const base = loadJurisdictionsConfig(TEST_CONFIG_PATH);
  const identities = new Map<string, TierIdentity>();
  for (const t of listTiers(base)) {
    identities.set(t.id, identityFromSecretKey(t.id, t.kind, ed25519Keygen().secretKey));
  }
  const copy = structuredClone(base);
  const set = (e: { id: string; publicKey: string | null }): void => {
    e.publicKey = identities.get(e.id)?.publicKeyB64u ?? null;
  };
  set(copy.federal);
  for (const st of copy.states) {
    set(st);
    for (const c of st.counties) set(c);
  }
  return { cfg: parseJurisdictionsConfig(copy), identities };
}

/** Applies federal's lifecycle for one election up to `state` (manifest stored when finalized). */
async function applyElection(
  pool: Pool,
  cfg: JurisdictionsConfig,
  federal: TierIdentity,
  board: ReturnType<typeof createBoardStore>,
  electionId: string,
  state: ElectionState,
  withManifest: boolean,
): Promise<void> {
  const trustees = listTrustees(cfg).map((t) => generateTrusteeKey(electionId, t.id));
  let manifest: SignedManifest | null = null;
  if (withManifest) {
    manifest = signManifest(
      buildManifest(cfg, {
        electionId,
        opensAt: '2026-12-01T00:00:00.000Z',
        closesAt: '2026-12-08T00:00:00.000Z',
        trustees: trustees.map((t) => t.json),
      }),
      federal,
    );
  }
  const records: SignedElectionRecord[] = [];
  let prev: SignedElectionRecord['record'] | null = null;
  for (;;) {
    const next = nextElectionState(prev?.to ?? null)!;
    const record = buildElectionRecord({
      electionId,
      prev,
      at: new Date(Date.parse('2026-12-01T00:00:00.000Z') + records.length * 60_000).toISOString(),
      manifestHash: stateRequiresManifest(next) ? manifestHash(manifest!.manifest) : null,
    });
    records.push(signElectionRecord(record, federal));
    prev = record;
    if (next === state) break;
  }
  await withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
    let stored = false;
    const store = async (): Promise<void> => {
      if (stored || manifest === null) return;
      await storeElectionManifest(client, board, {
        signed: manifest,
        manifestHash: manifestHash(manifest.manifest),
        storedAt: new Date(),
      });
      stored = true;
    };
    for (const signed of records) {
      if (stateRequiresManifest(signed.record.to)) await store();
      await applyElectionRecord(client, board, {
        signed,
        recordHash: electionRecordHash(signed.record),
        appliedAt: new Date(),
      });
    }
    await store();
  });
}

describe(
  'POST /roster at federal',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    const { cfg, identities } = testIdentities();
    const id = (tier: string): TierIdentity => identities.get(tier)!;
    let app: FastifyInstance;
    let pool: Pool;
    let seq = 100;
    const clock = Date.parse('2026-12-01T12:00:00.000Z');
    let tick = 0;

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
      pool = createPool(testDb('federal').app, 3);
      const board = createBoardStore(id(RECEIVER));
      const env = parseServerEnv({ TIER_ID: RECEIVER, DATABASE_URL: testDb('federal').app });
      const ctx = createTierContext({
        tier: getTier(cfg, RECEIVER),
        jurisdictions: cfg,
        identity: id(RECEIVER),
        pool,
        board,
        env,
        now: () => new Date(clock),
      });
      app = buildTierApp({
        tier: ctx.tier,
        jurisdictions: cfg,
        identity: id(RECEIVER),
        pool,
        board,
        reconciler: null,
        logger: false,
        extensions: [createVotingExtension(ctx, { rosterReceiver: true })],
      });
      await app.ready();
      const federal = id('federal');
      await applyElection(pool, cfg, federal, board, 'roster-open', 'OPEN', true);
      await applyElection(pool, cfg, federal, board, 'roster-ceremony', 'KEY_CEREMONY', true);
      await applyElection(pool, cfg, federal, board, 'roster-bare', 'KEY_CEREMONY', false);
      await applyElection(pool, cfg, federal, board, 'roster-draft', 'DRAFT', false);
      await applyElection(pool, cfg, federal, board, 'roster-closed', 'CLOSED', true);
    });
    after(async () => {
      await app?.close();
      await pool?.end();
    });

    const va = new VirtualAuthenticator({ origin: 'http://localhost:5173', rpId: 'localhost' });
    function newKey(): { credentialId: string; publicKey: string } {
      const r = va.createCredential({
        rp: { id: 'localhost', name: 'VotingSystem' },
        user: { id: bytesToB64u(randomBytes(32)), name: 'Vote key', displayName: 'Vote key' },
        challenge: bytesToB64u(randomBytes(32)),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      });
      const cose = va.credentials.find((c) => c.credentialId === r.id)!.publicKeyCose;
      return { credentialId: r.id, publicKey: bytesToB64u(cose) };
    }

    /** A roster_entry as the county's board serves it, signed with `signer`'s board key. */
    function entry(o: {
      electionId?: string;
      countyId?: string;
      alias: string;
      keys?: { credentialId: string; publicKey: string; algorithm?: number }[];
      signer?: TierIdentity;
      seq?: number;
    }): RosterEntryWire {
      const body = {
        electionId: o.electionId ?? 'roster-open',
        countyId: o.countyId ?? 'pine',
        alias: o.alias,
        credentials: (o.keys ?? [newKey()]).map(
          (k: { credentialId: string; publicKey: string; algorithm?: number }) => ({
            credentialId: k.credentialId,
            publicKey: k.publicKey,
            algorithm: k.algorithm ?? -7,
          }),
        ),
      };
      const prevHash = randomBytes(32);
      const s = o.seq ?? ++seq;
      const hash = computeEntryHash({ prevHash, seq: s, entryType: 'roster_entry', body });
      const signer = o.signer ?? id(body.countyId);
      return {
        seq: s,
        prevHash: bytesToB64u(prevHash),
        entryType: 'roster_entry',
        body,
        entryHash: bytesToB64u(hash),
        sig: bytesToB64u(signer.sign(SIG_TAGS.boardEntry, hash)),
        createdAt: new Date(clock).toISOString(),
      };
    }

    function push(
      e: unknown,
      sender: TierIdentity | null = id('pine'),
    ): Promise<LightMyRequestResponse> {
      const payload = JSON.stringify({ entry: e });
      tick += 1; // tier signatures are checked against the real clock (as peers sign with it)
      const headers =
        sender === null
          ? {}
          : signRequest(sender, {
              method: 'POST',
              path: '/roster',
              audience: RECEIVER,
              body: new TextEncoder().encode(payload),
              nowMs: Date.now() + tick,
            });
      return app.inject({
        method: 'POST',
        url: '/roster',
        payload,
        headers: { 'content-type': 'application/json', ...headers },
      });
    }

    const alias = (): string => bytesToB64u(randomBytes(16));
    const expectError = (res: LightMyRequestResponse, status: number, error: string): void => {
      assert.equal(res.statusCode, status, res.body);
      assert.equal((res.json() as { error: string }).error, error);
    };

    it('stores the county entry as its own roster_entry; repeats and stale entries are idempotent', async () => {
      const a = alias();
      const first = entry({ alias: a });
      const res = await push(first);
      assert.equal(res.statusCode, 200, res.body);
      const body = RosterPushResponseSchema.parse(res.json());
      assert.equal(body.tier, RECEIVER);
      assert.equal(body.applied, true);
      assert.equal(body.countyBoardSeq, first.seq);
      const own = await pool.query<{ body: unknown }>(
        'SELECT body FROM board_entries WHERE seq = $1',
        [body.boardSeq],
      );
      assert.deepEqual(own.rows[0]?.body, first.body);
      const again = RosterPushResponseSchema.parse((await push(first)).json());
      assert.deepEqual([again.applied, again.boardSeq], [false, null]);
      // A newer key replaces it; the older entry arriving late changes nothing.
      const second = entry({ alias: a });
      assert.equal(RosterPushResponseSchema.parse((await push(second)).json()).applied, true);
      assert.equal(RosterPushResponseSchema.parse((await push(first)).json()).applied, false);
      const page = RosterPageSchema.parse(
        (await app.inject({ url: '/roster?election=roster-open&county=pine' })).json(),
      );
      const keys = page.aliases.find((x) => x.alias === a)?.keys ?? [];
      assert.deepEqual(
        keys.map((k) => [k.credentialId, k.status, k.countyBoardSeq]),
        [
          [first.body.credentials[0]!.credentialId, 'revoked', first.seq],
          [second.body.credentials[0]!.credentialId, 'active', second.seq],
        ],
      );
    });

    it('a tier signature from the county itself is required', async () => {
      const e = entry({ alias: alias() });
      expectError(await push(e, null), 401, 'bad_tier_signature');
      expectError(await push(e, id('aurora')), 401, 'bad_tier_signature'); // a state's key
      expectError(await push(e, id('federal')), 401, 'bad_tier_signature');
      expectError(await push(e, id('harbor')), 400, 'county_mismatch'); // another county's key
      expectError(await push(e, id('cedar')), 400, 'county_mismatch');
      // A county of another state pushing its own entry is fine: federal holds every county.
      const harbor = await push(entry({ alias: alias(), countyId: 'harbor' }), id('harbor'));
      assert.equal(RosterPushResponseSchema.parse(harbor.json()).applied, true);
    });

    it('entry_invalid: tampered body, wrong signer, two keys, bad COSE, algorithm mismatch', async () => {
      const tampered = entry({ alias: alias() });
      tampered.body.alias = alias();
      expectError(await push(tampered), 400, 'entry_invalid');
      expectError(await push(entry({ alias: alias(), signer: id('cedar') })), 400, 'entry_invalid');
      expectError(
        await push(entry({ alias: alias(), keys: [newKey(), newKey()] })),
        400,
        'entry_invalid',
      );
      const garbage = {
        credentialId: bytesToB64u(randomBytes(32)),
        publicKey: bytesToB64u(randomBytes(77)),
      };
      expectError(await push(entry({ alias: alias(), keys: [garbage] })), 400, 'entry_invalid');
      expectError(
        await push(entry({ alias: alias(), keys: [{ ...newKey(), algorithm: -8 }] })),
        400,
        'entry_invalid',
      );
      expectError(
        await push(entry({ alias: alias(), keys: [{ ...newKey(), algorithm: -3 }] })),
        400,
        'entry_invalid',
      );
      expectError(await push({ nope: true }), 400, 'bad_request');
    });

    it('election states: 503 before the manifest, accepted in KEY_CEREMONY with it and OPEN, 409 after close', async () => {
      for (const electionId of ['roster-unknown', 'roster-draft', 'roster-bare']) {
        expectError(
          await push(entry({ alias: alias(), electionId })),
          503,
          'election_not_open_yet',
        );
      }
      for (const electionId of ['roster-ceremony', 'roster-open']) {
        const res = await push(entry({ alias: alias(), electionId }));
        assert.equal(RosterPushResponseSchema.parse(res.json()).applied, true, electionId);
      }
      expectError(
        await push(entry({ alias: alias(), electionId: 'roster-closed' })),
        409,
        'election_closed',
      );
    });

    it('conflicts: an alias of another county, a credential id already stored', async () => {
      const a = alias();
      const key = newKey();
      assert.equal((await push(entry({ alias: a, keys: [key] }))).statusCode, 200);
      expectError(
        await push(entry({ alias: a, countyId: 'cedar' }), id('cedar')),
        409,
        'alias_conflict',
      );
      expectError(
        await push(entry({ alias: a, countyId: 'harbor' }), id('harbor')),
        409,
        'alias_conflict',
      );
      expectError(await push(entry({ alias: alias(), keys: [key] })), 409, 'credential_conflict');
      expectError(
        await push(entry({ alias: a, keys: [key], electionId: 'roster-ceremony' })),
        409,
        'credential_conflict',
      );
    });
  },
);
