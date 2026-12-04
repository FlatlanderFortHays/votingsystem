// demoCheats (Phase 5b spec 8.2, 10.3; THREAT_MODEL S01-S03, S14, S23): Simulate cheating's insider
// against real tier-bound databases (the harness's throwaway county database as pine and state
// database as aurora; common migrations), prepared like access-grants.test.ts: an election_state
// row and a stored manifest built with real trustee keys, honest ballots cast into both, and a
// temp keys folder with the two tiers' signing keys. Each method's effect on the tier's tables:
// stuff writes N ballots, N roster keys and 2N county-signed board entries whose totals decrypt
// (with the trustees' secrets) to the stuffed team, the chain still verifies and the own-row sweep
// finds nothing; toss deletes whole aliases and the totals and counters match what is left; edit
// rewrites rows the stored-ballot check now refuses, tc unchanged, totals moved with them. After
// every method the append-only trigger is back (the owner's UPDATE raises VS001) and no owner
// connection stays open. Refusals: too_late after the count started, not_simulator_election,
// wrong_tier, unknown_tier, and a bad owner URL is CheatError('failed') without the URL.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import {
  addCiphertexts,
  ciphertextFromBytes,
  ciphertextFromJson,
  ciphertextToBytes,
  decodeNonIdentityPoint,
  decryptWithSecret,
  encryptBallot,
  generateTrusteeKey,
  scalarAdd,
  ZERO_CIPHERTEXT,
  type Ciphertext,
  type Scalar,
} from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  electionRecordHash,
  manifestHash,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
} from '@vs/crypto/election';
import { bytesToB64u, computeTrackingCode, ed25519Keygen, randomBytes } from '@vs/crypto/ledger';
import {
  bindDatabaseToTier,
  COMMON_MIGRATIONS_DIR,
  createBoardStore,
  createPool,
  identityFromSecretKey,
  runMigrations,
  withTransaction,
  type BoardStore,
  type Pool,
} from '@vs/server-core';
import {
  applyElectionRecord,
  COUNT_LOOK_LOCK_KEY,
  ELECTION_LOCK_KEY,
  readElectionHead,
  storeElectionManifest,
} from '@vs/server-core/lifecycle';
import {
  applyBallotToTotals,
  STORED_BALLOT_COLUMNS,
  verifiedStoredRequest,
  type StoredBallotRowFull,
} from '@vs/server-core/voting';
import {
  ballotStyleSpecFromManifest,
  CastRequestSchema,
  envSuffix,
  listTrustees,
  parseJurisdictionsConfig,
  stateRequiresManifest,
  type CastRequestWire,
  type ElectionManifest,
  type ElectionRecord,
  type EncryptedBallotWire,
  type JurisdictionsConfig,
  type SignedElectionRecord,
  type SignedManifest,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { CheatError } from '@vs/simulator';
import { testDb, underHarness, type TestDbKind } from '@vs/test-harness/env';
import { demoCheats, pickRandom } from '../src/cheat.js';

const E = 'sim-20261203-120000';
const AT = '2026-12-03T12:00:00.000Z';
const WEB_ORIGIN = 'http://localhost:5173';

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

/** One owner connection for a check, closed right after (the owner role allows 2). */
async function asOwner<T>(kind: TestDbKind, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: testDb(kind).owner });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

interface Tier {
  id: string;
  kind: TestDbKind;
  pool: Pool;
  board: BoardStore;
}

describe('demoCheats', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let cfg: JurisdictionsConfig;
  let keysDir: string;
  let pine: Tier;
  let aurora: Tier;
  let fed: Tier;
  let manifest: ElectionManifest;
  let signedManifest: SignedManifest;
  let records: SignedElectionRecord[];
  let jointSecret: Scalar;
  let federalSign: ReturnType<typeof signerFromSecretKey>;
  let urls: Record<string, string>;

  /** Applies federal's records this tier has not applied yet (manifest before it is needed). */
  const applyRecords = async (tier: Tier): Promise<void> => {
    await withTransaction(tier.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
      const head = await readElectionHead(client, E);
      let stored = head?.manifest != null;
      for (const signed of records) {
        if (signed.record.seq <= (head?.last?.seq ?? 0)) continue;
        if (!stored && stateRequiresManifest(signed.record.to)) {
          await storeElectionManifest(client, tier.board, {
            signed: signedManifest,
            manifestHash: manifestHash(manifest),
            storedAt: new Date(AT),
          });
          stored = true;
        }
        await applyElectionRecord(client, tier.board, {
          signed,
          recordHash: electionRecordHash(signed.record),
          appliedAt: new Date(AT),
        });
      }
    });
  };
  const nextRecord = (): void => {
    const prev: ElectionRecord | null = records.at(-1)?.record ?? null;
    const record = buildElectionRecord({
      electionId: E,
      prev,
      at: AT,
      manifestHash: prev === null || prev.to === 'DRAFT' ? null : manifestHash(manifest),
    });
    records.push(signElectionRecord(record, federalSign));
  };

  /** An honest ballot request (valid proofs, tc matching; the assertion is a placeholder). */
  const honestRequest = (alias: string, seq: number, team: string): CastRequestWire => {
    const style = ballotStyleSpecFromManifest(manifest, 'pine');
    const choices: Record<string, string[]> = {};
    for (const c of style.contests) {
      choices[c.contestId] =
        c.contestId === 'president'
          ? [team, ...c.options.filter((o) => o !== team)].slice(0, c.selections)
          : c.options.slice(0, c.selections);
    }
    const { ballot } = encryptBallot({
      electionId: E,
      jointKey: decodeNonIdentityPoint(manifest.jointKey),
      alias,
      style,
      choices,
    });
    return CastRequestSchema.parse({
      electionId: E,
      countyId: 'pine',
      alias,
      seq,
      ballot,
      tc: bytesToB64u(computeTrackingCode(ballot)),
      webauthn: {
        credentialId: bytesToB64u(randomBytes(16)),
        authenticatorData: bytesToB64u(randomBytes(37)),
        clientDataJSON: bytesToB64u(randomBytes(40)),
        signature: bytesToB64u(randomBytes(70)),
      },
    });
  };

  /** Stores a ballot as the intake would (board entry, row, totals) at one tier. */
  const cast = async (tier: Tier, req: CastRequestWire, superseded: EncryptedBallotWire | null) => {
    await withTransaction(tier.pool, async (client) => {
      const entry = await tier.board.append(client, 'ballot_cast', {
        electionId: E,
        countyId: 'pine',
        alias: req.alias,
        seq: req.seq,
        tc: req.tc,
      });
      await client.query(
        `INSERT INTO ballots (election_id, county_id, alias, seq, tc, request, board_seq, received_at)
         VALUES ($1, 'pine', $2, $3, $4, $5::jsonb, $6, $7)`,
        [
          E,
          req.alias,
          req.seq,
          Buffer.from(req.tc, 'base64url'),
          JSON.stringify(req),
          entry.seq,
          new Date(AT),
        ],
      );
      await applyBallotToTotals(client, {
        electionId: E,
        countyId: 'pine',
        ballot: req.ballot,
        superseded,
        now: new Date(AT),
      });
    });
  };

  const rowsOf = async (tier: Tier): Promise<StoredBallotRowFull[]> =>
    (
      await tier.pool.query<StoredBallotRowFull>(
        `SELECT ${STORED_BALLOT_COLUMNS} FROM ballots WHERE election_id = $1 ORDER BY board_seq`,
        [E],
      )
    ).rows;

  /** The active rows (newest seq per alias). */
  const activeOf = (rows: readonly StoredBallotRowFull[]): StoredBallotRowFull[] => {
    const byAlias = new Map<string, StoredBallotRowFull>();
    for (const r of rows) {
      const cur = byAlias.get(r.alias);
      if (cur === undefined || cur.seq < r.seq) byAlias.set(r.alias, r);
    }
    return [...byAlias.values()];
  };

  /** Totals must be exactly the sum of the active ballots; counters must match the rows. */
  const assertTotalsMatchRows = async (tier: Tier): Promise<void> => {
    const rows = await rowsOf(tier);
    const active = activeOf(rows);
    const sums = new Map<string, Ciphertext>();
    for (const r of active) {
      const ballot = CastRequestSchema.parse(r.request).ballot;
      for (const c of ballot.contests) {
        for (const s of c.selections) {
          const key = `${c.contestId}/${s.optionId}`;
          sums.set(key, addCiphertexts(sums.get(key) ?? ZERO_CIPHERTEXT, ciphertextFromJson(s)));
        }
      }
    }
    const { rows: totals } = await tier.pool.query<{
      contest_id: string;
      option_id: string;
      alpha: Buffer;
      beta: Buffer;
      ballot_count: number;
    }>(
      'SELECT contest_id, option_id, alpha, beta, ballot_count FROM totals WHERE election_id = $1',
      [E],
    );
    assert.ok(totals.length > 0);
    for (const t of totals) {
      const want = ciphertextToBytes(sums.get(`${t.contest_id}/${t.option_id}`) ?? ZERO_CIPHERTEXT);
      assert.ok(
        Buffer.from(want.alpha).equals(t.alpha),
        `${tier.id} ${t.contest_id}/${t.option_id}`,
      );
      assert.ok(Buffer.from(want.beta).equals(t.beta), `${tier.id} ${t.contest_id}/${t.option_id}`);
      assert.equal(t.ballot_count, active.length);
    }
    const { rows: counters } = await tier.pool.query<{
      ballot_count: number;
      submission_count: number;
    }>('SELECT ballot_count, submission_count FROM counters WHERE election_id = $1', [E]);
    assert.deepEqual(counters[0], { ballot_count: active.length, submission_count: rows.length });
  };

  /** The headline contest's counts, decrypted from the totals with the trustees' secrets. */
  const headlineCounts = async (tier: Tier): Promise<Record<string, number>> => {
    const { rows } = await tier.pool.query<{ option_id: string; alpha: Buffer; beta: Buffer }>(
      `SELECT option_id, alpha, beta FROM totals WHERE election_id = $1 AND contest_id = 'president'`,
      [E],
    );
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[r.option_id] = decryptWithSecret(
        ciphertextFromBytes({ alpha: Uint8Array.from(r.alpha), beta: Uint8Array.from(r.beta) }),
        jointSecret,
        200,
      );
    }
    return out;
  };

  /** The trigger is back and no owner connection is left behind. */
  const assertCleanAfter = async (tier: Tier): Promise<void> => {
    await asOwner(tier.kind, async (c) => {
      await assert.rejects(
        c.query(
          'UPDATE ballots SET received_at = received_at WHERE board_seq = (SELECT min(board_seq) FROM ballots)',
        ),
        (e: { code?: string }) => e.code === 'VS001',
      );
      let others = -1;
      for (let i = 0; i < 50; i++) {
        const { rows } = await c.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE usename = current_user AND pid <> pg_backend_pid()`,
        );
        others = Number(rows[0]?.n);
        if (others === 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(others, 0, 'an owner connection was left open');
    });
  };

  before(async () => {
    const base = structuredClone(loadJurisdictionsConfig(TEST_CONFIG_PATH));
    const fed_ = ed25519Keygen();
    const pineKey = ed25519Keygen();
    const auroraKey = ed25519Keygen();
    base.federal.publicKey = bytesToB64u(fed_.publicKey);
    const aur = base.states.find((s) => s.id === 'aurora');
    const pin = aur?.counties.find((c) => c.id === 'pine');
    assert.ok(aur && pin);
    aur.publicKey = bytesToB64u(auroraKey.publicKey);
    pin.publicKey = bytesToB64u(pineKey.publicKey);
    cfg = parseJurisdictionsConfig(base);
    federalSign = signerFromSecretKey(fed_.secretKey);
    keysDir = await mkdtemp(join(tmpdir(), 'vs-cheat-keys-'));
    for (const [id, k] of [
      ['pine', pineKey],
      ['aurora', auroraKey],
    ] as const) {
      await writeFile(
        join(keysDir, `${id}.key`),
        JSON.stringify({
          format: 'vs-tier-key/v1',
          tierId: id,
          algorithm: 'Ed25519',
          secretKey: bytesToB64u(k.secretKey),
          publicKey: bytesToB64u(k.publicKey),
          createdAt: AT,
        }),
        { mode: 0o600 },
      );
    }
    await freshBound('county', 'pine');
    await freshBound('state', 'aurora');
    await freshBound('federal', 'federal');
    fed = {
      id: 'federal',
      kind: 'federal',
      pool: createPool(testDb('federal').app, 2),
      board: createBoardStore(identityFromSecretKey('federal', 'federal', fed_.secretKey)),
    };
    pine = {
      id: 'pine',
      kind: 'county',
      pool: createPool(testDb('county').app, 2),
      board: createBoardStore(identityFromSecretKey('pine', 'county', pineKey.secretKey)),
    };
    aurora = {
      id: 'aurora',
      kind: 'state',
      pool: createPool(testDb('state').app, 2),
      board: createBoardStore(identityFromSecretKey('aurora', 'state', auroraKey.secretKey)),
    };
    // The election with real trustee keys, up to OPEN, at both tiers.
    const trustees = listTrustees(cfg).map((t) => generateTrusteeKey(E, t.id));
    jointSecret = trustees.reduce((acc, t) => scalarAdd(acc, t.secret), 0n);
    manifest = buildManifest(cfg, {
      electionId: E,
      opensAt: AT,
      closesAt: '2026-12-10T12:00:00.000Z',
      trustees: trustees.map((t) => t.json),
      includeOptional: [],
    });
    signedManifest = signManifest(manifest, federalSign);
    records = [];
    nextRecord(); // DRAFT
    nextRecord(); // KEY_CEREMONY
    nextRecord(); // OPEN
    for (const tier of [pine, aurora, fed]) await applyRecords(tier);
    // Honest ballots at both: rivers, rivers, summit, and one alias that re-voted (summit -> rivers).
    const a = [0, 1, 2, 3].map(() => bytesToB64u(randomBytes(16)));
    const first = [
      honestRequest(a[0] as string, 1, 'rivers'),
      honestRequest(a[1] as string, 1, 'rivers'),
      honestRequest(a[2] as string, 1, 'summit'),
      honestRequest(a[3] as string, 1, 'summit'),
    ];
    const revote = honestRequest(a[3] as string, 2, 'rivers');
    for (const tier of [pine, aurora]) {
      for (const req of first) await cast(tier, req, null);
      await cast(tier, revote, (first[3] as CastRequestWire).ballot);
    }
    urls = {
      [`MIGRATION_DATABASE_URL_${envSuffix('pine')}`]: testDb('county').owner,
      [`MIGRATION_DATABASE_URL_${envSuffix('aurora')}`]: testDb('state').owner,
      [`DATABASE_URL_${envSuffix('pine')}`]: testDb('county').app,
      [`DATABASE_URL_${envSuffix('aurora')}`]: testDb('state').app,
      [`MIGRATION_DATABASE_URL_${envSuffix('federal')}`]: testDb('federal').owner,
    };
  });

  after(async () => {
    await pine?.pool.end();
    await aurora?.pool.end();
    await fed?.pool.end();
    if (keysDir !== undefined) await rm(keysDir, { recursive: true, force: true });
    // Leave the shared test databases empty for the next file.
    await freshBound('county', 'pine');
    await freshBound('state', 'aurora');
    await freshBound('federal', 'federal');
  });

  const cheats = () => demoCheats(cfg, urls, { keysDir, webOrigin: WEB_ORIGIN });

  it('pickRandom picks min(n, length) distinct items', () => {
    const items = [1, 2, 3, 4, 5];
    const picked = pickRandom(items, 3);
    assert.equal(picked.length, 3);
    assert.equal(new Set(picked).size, 3);
    assert.ok(picked.every((x) => items.includes(x)));
    assert.equal(pickRandom(items, 9).length, 5);
    assert.deepEqual(pickRandom([], 2), []);
  });

  it('honest start: totals match the rows at both tiers and decrypt to the ballots cast', async () => {
    for (const tier of [pine, aurora]) {
      await assertTotalsMatchRows(tier);
      const c = await headlineCounts(tier);
      assert.equal(c.rivers, 3);
      assert.equal(c.summit, 1);
    }
  });

  it('stuff at pine: N ballots, N roster keys, 2N signed board entries; totals move; the sweep finds nothing', async () => {
    const boardBefore = await pine.board.head(pine.pool);
    const before = await rowsOf(pine);
    const out = await cheats().run({
      method: 'stuff',
      electionId: E,
      countyId: 'pine',
      tierId: 'pine',
      count: 3,
      optionId: 'summit',
    });
    assert.deepEqual(out, {
      method: 'stuff',
      tierId: 'pine',
      countyId: 'pine',
      requested: 3,
      affected: 3,
    });
    const rows = await rowsOf(pine);
    assert.equal(rows.length, before.length + 3);
    const { rows: keys } = await pine.pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM roster_keys WHERE election_id = $1',
      [E],
    );
    assert.equal(Number(keys[0]?.n), 3);
    assert.equal((await pine.board.head(pine.pool)).seq, boardBefore.seq + 6);
    const chain = await pine.board.verifyChain(pine.pool);
    assert.equal(chain.ok, true);
    // Valid proofs and tracking codes: the own-row check finds nothing wrong.
    assert.ok(rows.every((r) => verifiedStoredRequest(r) !== null));
    await assertTotalsMatchRows(pine);
    const c = await headlineCounts(pine);
    assert.equal(c.rivers, 3);
    assert.equal(c.summit, 4);
    // Nothing was pushed anywhere: aurora is unchanged.
    assert.equal((await rowsOf(aurora)).length, before.length);
    await assertCleanAfter(pine);
  });

  it('toss at pine: whole aliases deleted; totals and counters match what is left', async () => {
    const before = activeOf(await rowsOf(pine));
    const out = await cheats().run({
      method: 'toss',
      electionId: E,
      countyId: 'pine',
      tierId: 'pine',
      count: 3,
      optionId: null,
    });
    assert.equal(out.affected, 3);
    const after = await rowsOf(pine);
    const left = activeOf(after);
    assert.equal(left.length, before.length - 3);
    // Whole aliases: no alias keeps only an older seq.
    const aliases = new Set(after.map((r) => r.alias));
    assert.equal(aliases.size, left.length);
    await assertTotalsMatchRows(pine);
    const chain = await pine.board.verifyChain(pine.pool);
    assert.equal(chain.ok, true); // board entries stay
    await assertCleanAfter(pine);
  });

  it('edit at aurora: rows rewritten for the team, tc unchanged, the stored-ballot check refuses them', async () => {
    const before = await rowsOf(aurora);
    const out = await cheats().run({
      method: 'edit',
      electionId: E,
      countyId: 'pine',
      tierId: 'aurora',
      count: 2,
      optionId: 'summit',
    });
    assert.deepEqual(out, {
      method: 'edit',
      tierId: 'aurora',
      countyId: 'pine',
      requested: 2,
      affected: 2,
    });
    const after = await rowsOf(aurora);
    assert.equal(after.length, before.length);
    const changed = after.filter((r) => verifiedStoredRequest(r) === null);
    assert.equal(changed.length, 2);
    for (const r of changed) {
      const old = before.find((b) => b.alias === r.alias && b.seq === r.seq);
      assert.ok(old);
      assert.ok(Buffer.from(old.tc).equals(Buffer.from(r.tc)), 'tc column unchanged');
      const req = r.request as { tc: string; webauthn: unknown };
      assert.equal(req.tc, (old.request as { tc: string }).tc);
      assert.deepEqual(req.webauthn, (old.request as { webauthn: unknown }).webauthn);
      // The new ciphertext is for summit.
      const ballot = CastRequestSchema.parse(r.request).ballot;
      const president = ballot.contests.find((c) => c.contestId === 'president');
      const summit = president?.selections.find((s) => s.optionId === 'summit');
      assert.ok(summit);
      assert.equal(decryptWithSecret(ciphertextFromJson(summit), jointSecret, 1), 1);
    }
    await assertTotalsMatchRows(aurora);
    await assertCleanAfter(aurora);
  });

  it('refuses: not_simulator_election, unknown_tier, wrong_tier', async () => {
    const base = {
      method: 'stuff' as const,
      electionId: E,
      countyId: 'pine',
      tierId: 'pine',
      count: 1,
      optionId: 'rivers',
    };
    const code = async (r: typeof base | Record<string, unknown>): Promise<string> => {
      try {
        await cheats().run(r as typeof base);
        return 'none';
      } catch (error) {
        assert.ok(error instanceof CheatError);
        return error.code;
      }
    };
    assert.equal(await code({ ...base, electionId: 'vote-test' }), 'not_simulator_election');
    assert.equal(await code({ ...base, tierId: 'nowhere' }), 'unknown_tier');
    assert.equal(await code({ ...base, tierId: 'aurora' }), 'wrong_tier'); // a county stuffs
    assert.equal(await code({ ...base, method: 'edit', tierId: 'pine' }), 'wrong_tier'); // a state edits
    assert.equal(
      await code({ ...base, method: 'toss', countyId: 'aurora', tierId: 'aurora', optionId: null }),
      'wrong_tier',
    );
    assert.equal(await code({ ...base, optionId: 'nobody' }), 'unknown_option');
    // None of them wrote anything.
    await assertCleanAfter(pine);
  });

  it('a bad owner URL is CheatError failed, whose message holds no URL or password', async () => {
    const broken = demoCheats(
      cfg,
      {
        [`MIGRATION_DATABASE_URL_${envSuffix('pine')}`]:
          'postgres://vote_owner:hunter2@127.0.0.1:1/nowhere',
      },
      { keysDir, webOrigin: WEB_ORIGIN },
    );
    await assert.rejects(
      broken.run({
        method: 'toss',
        electionId: E,
        countyId: 'pine',
        tierId: 'pine',
        count: 1,
        optionId: null,
      }),
      (e: Error) => {
        assert.ok(e instanceof CheatError);
        assert.equal(e.code, 'failed');
        assert.equal(e.message.includes('hunter2'), false);
        assert.equal(e.message.includes('postgres'), false);
        assert.equal(String(e.stack).includes('hunter2'), false);
        return true;
      },
    );
    // A missing key file is 'failed' too, without its path.
    const noKeys = demoCheats(cfg, urls, {
      keysDir: join(keysDir, 'missing'),
      webOrigin: WEB_ORIGIN,
    });
    await assert.rejects(
      noKeys.run({
        method: 'toss',
        electionId: E,
        countyId: 'pine',
        tierId: 'pine',
        count: 1,
        optionId: null,
      }),
      (e: Error) =>
        e instanceof CheatError && e.code === 'failed' && !e.message.includes('missing'),
    );
  });

  it("waits for federal's count-look lock: busy while start-count holds it, nothing written (F3)", async () => {
    const holder = new pg.Client({ connectionString: testDb('federal').app });
    await holder.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [COUNT_LOOK_LOCK_KEY]);
      const before = (await rowsOf(pine)).length;
      await assert.rejects(
        cheats().run({
          method: 'stuff',
          electionId: E,
          countyId: 'pine',
          tierId: 'pine',
          count: 1,
          optionId: 'rivers',
        }),
        (e: Error) => e instanceof CheatError && e.code === 'busy',
      );
      assert.equal((await rowsOf(pine)).length, before);
    } finally {
      await holder.end();
    }
  });

  it('CLOSED still allows a cheat; after the count started (TALLYING) it is too_late', async () => {
    nextRecord(); // CLOSED
    await applyRecords(pine);
    await applyRecords(fed);
    const out = await cheats().run({
      method: 'stuff',
      electionId: E,
      countyId: 'pine',
      tierId: 'pine',
      count: 1,
      optionId: 'rivers',
    });
    assert.equal(out.affected, 1);
    nextRecord(); // TALLYING
    // F3: federal has started the count while pine has not applied record 5 yet: too late already.
    await applyRecords(fed);
    const early = (await rowsOf(pine)).length;
    await assert.rejects(
      cheats().run({
        method: 'stuff',
        electionId: E,
        countyId: 'pine',
        tierId: 'pine',
        count: 1,
        optionId: 'rivers',
      }),
      (e: Error) => e instanceof CheatError && e.code === 'too_late',
    );
    assert.equal((await rowsOf(pine)).length, early);
    await applyRecords(pine);
    const before = (await rowsOf(pine)).length;
    await assert.rejects(
      cheats().run({
        method: 'stuff',
        electionId: E,
        countyId: 'pine',
        tierId: 'pine',
        count: 1,
        optionId: 'rivers',
      }),
      (e: Error) => e instanceof CheatError && e.code === 'too_late',
    );
    assert.equal((await rowsOf(pine)).length, before);
    await assertCleanAfter(pine);
  });
});
