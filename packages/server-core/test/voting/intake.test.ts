// The shared intake (DESIGN 10.3; spec 4.5): every row of the refusal table, in order, with the
// FIRST failing step answering; replay, order, re-vote limit and a key revoked between the
// roster check and the commit; the signed confirmation and its received_at round trip.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { bytesToB64u, randomBytes, verifyConfirmationSignature } from '@vs/crypto/ledger';
import {
  SignedConfirmationSchema,
  type CastRequestWire,
  type SignedConfirmation,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import type { Pool } from '../../src/index.js';
import { createVotingExtension } from '../../src/voting/index.js';
import { FederalSim, identityOf } from '../lifecycle/helpers.js';
import {
  addRosterKey,
  applySim,
  ELECTION,
  expectError,
  expectOk,
  makeCast,
  newWorld,
  post,
  signCast,
  signSpoil,
  startVotingTier,
  T0,
  Voter,
  type VotingTier,
  type World,
} from './helpers.js';

const IDENTITY_POINT = 'A'.repeat(43);

function clone<T>(v: T): T {
  return structuredClone(v);
}

describe('intake (DESIGN 10.3)', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const world = newWorld();
  let pine: VotingTier;
  let revokeHook: (() => Promise<void>) | null = null;

  const cast = (req: unknown, tier: VotingTier = pine) => post(tier.app, '/ballots', req);

  async function freshVoter(): Promise<Voter> {
    const voter = new Voter();
    voter.newKey();
    await addRosterKey(pine, voter.rosterBody(ELECTION));
    return voter;
  }

  /** Another election, applied at pine up to `state`. */
  async function otherElection(
    id: string,
    state: 'DRAFT' | 'KEY_CEREMONY' | 'CLOSED',
  ): Promise<World> {
    const w: World = {
      ...world,
      sim: new FederalSim(world.cfg, identityOf(world.identities, 'federal'), id),
    };
    w.sim.advanceTo(state);
    await applySim(pine, w.sim);
    return w;
  }

  before(async () => {
    world.sim.advanceTo('OPEN');
    // Every connect() of the context's pool first runs revokeHook once (the store transaction is
    // the intake's first connect: steps 1-5 use pool.query).
    pine = await startVotingTier(world, 'pine', {
      wrapPool: (pool: Pool): Pool =>
        new Proxy(pool, {
          get(target, prop) {
            if (prop === 'connect') {
              return async () => {
                const hook = revokeHook;
                revokeHook = null;
                if (hook !== null) await hook();
                return target.connect();
              };
            }
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === 'function'
              ? (value as (...a: unknown[]) => unknown).bind(target)
              : value;
          },
        }),
    });
    await applySim(pine, world.sim);
  });
  after(async () => {
    await pine?.close();
  });
  beforeEach(() => {
    world.clock.ms = T0;
    revokeHook = null;
  });

  it('stores a valid ballot: a signed confirmation, the row, the board entry, totals, counters', async () => {
    const voter = await freshVoter();
    const req = makeCast(world, voter, { seq: 1 });
    const res = await cast(req);
    const signed = SignedConfirmationSchema.parse(expectOk(res));
    const c = signed.confirmation;
    assert.deepEqual(
      {
        tier: c.tier,
        electionId: c.electionId,
        countyId: c.countyId,
        alias: c.alias,
        seq: c.seq,
        tc: c.tc,
      },
      {
        tier: 'pine',
        electionId: ELECTION,
        countyId: 'pine',
        alias: voter.alias,
        seq: 1,
        tc: req.tc,
      },
    );
    assert.ok(verifyConfirmationSignature(c, signed.signature, pine.ctx.identity.publicKeyB64u));
    assert.equal(
      verifyConfirmationSignature(
        c,
        signed.signature,
        identityOf(world.identities, 'aurora').publicKeyB64u,
      ),
      false,
    );
    const row = await pine.pool.query<{ received_at: Date; board_seq: string; request: unknown }>(
      'SELECT received_at, board_seq, request FROM ballots WHERE alias = $1',
      [voter.alias],
    );
    assert.equal(row.rows[0]?.received_at.toISOString(), c.receivedAt);
    assert.equal(c.receivedAt, new Date(T0).toISOString());
    assert.equal(Number(row.rows[0]?.board_seq), c.boardSeq);
    assert.deepEqual(row.rows[0]?.request, JSON.parse(JSON.stringify(req)));
    const entry = await pine.board.get(pine.pool, c.boardSeq);
    assert.equal(entry?.entryType, 'ballot_cast');
    assert.deepEqual(entry?.body, {
      electionId: ELECTION,
      countyId: 'pine',
      alias: voter.alias,
      seq: 1,
      tc: req.tc,
    });
    const counters = await pine.pool.query(
      'SELECT ballot_count, submission_count FROM counters WHERE election_id = $1',
      [ELECTION],
    );
    assert.deepEqual(counters.rows[0], { ballot_count: 1, submission_count: 1 });
    const selections = req.ballot.contests.reduce((n, c) => n + c.selections.length, 0);
    const totals = await pine.pool.query('SELECT count(*)::int AS n FROM totals');
    assert.equal(totals.rows[0]?.n, selections);
  });

  // ---- route ----

  it('route: the per-client cast limit counts every request (429 rate_limited)', async () => {
    const limited = await startVotingTier(world, 'pine', {
      reset: false,
      env: { RATE_LIMIT_MULTIPLIER: '1' },
    });
    try {
      for (let i = 0; i < 30; i++) expectError(await cast({}, limited), 400, 'bad_request');
      const res = await cast({}, limited);
      expectError(res, 429, 'rate_limited');
      assert.ok(Number(res.headers['retry-after']) > 0);
    } finally {
      await limited.close();
    }
  });

  it('route: a body that is not a cast request -> 400 bad_request', async () => {
    const voter = await freshVoter();
    expectError(await cast({}), 400, 'bad_request');
    const req = makeCast(world, voter, { seq: 1 });
    expectError(await cast({ ...req, extra: 1 }), 400, 'bad_request');
    expectError(await cast({ ...req, electionId: 'other-election' }), 400, 'bad_request');
  });

  // ---- step 1 ----

  it('1: unknown, DRAFT or KEY_CEREMONY here -> 503 election_not_open_yet', async () => {
    const voter = await freshVoter();
    const unknown = { ...makeCast(world, voter, { seq: 1, electionId: 'nowhere-election' }) };
    expectError(await cast(unknown), 503, 'election_not_open_yet');
    for (const [id, state] of [
      ['vote-draft', 'DRAFT'],
      ['vote-ceremony', 'KEY_CEREMONY'],
    ] as const) {
      await otherElection(id, state);
      expectError(
        await cast(makeCast(world, voter, { seq: 1, electionId: id })),
        503,
        'election_not_open_yet',
      );
    }
  });

  it('1: CLOSED -> 409 election_closed, even with a bad proof (the first step wins)', async () => {
    const closed = await otherElection('vote-closed', 'CLOSED');
    const voter = new Voter();
    voter.newKey();
    const req = makeCast(closed, voter, { seq: 1 });
    expectError(await cast(req), 409, 'election_closed');
    const bad = clone(req);
    const sels = bad.ballot.contests[0]!.selections;
    [sels[0]!.proof01, sels[1]!.proof01] = [sels[1]!.proof01, sels[0]!.proof01];
    expectError(await cast(signCast(voter, bad)), 409, 'election_closed');
  });

  it('1: outside the manifest window -> 409 outside_window', async () => {
    const voter = await freshVoter();
    const req = makeCast(world, voter, { seq: 1 });
    world.clock.ms = Date.parse('2026-11-30T23:59:59.999Z');
    expectError(await cast(req), 409, 'outside_window');
    world.clock.ms = Date.parse('2026-12-08T00:00:00.000Z'); // closesAt is exclusive
    expectError(await cast(req), 409, 'outside_window');
    world.clock.ms = T0;
    expectOk(await cast(req));
  });

  // ---- step 2 ----

  it('2: a county this tier does not hold -> 404 county_not_in_scope (before the roster)', async () => {
    const voter = await freshVoter();
    for (const countyId of ['cedar', 'harbor']) {
      expectError(
        await cast(makeCast(world, voter, { seq: 1, countyId })),
        404,
        'county_not_in_scope',
      );
    }
  });

  // ---- step 3 ----

  it('3: an alias without roster keys -> 403 not_in_roster (before the tc check)', async () => {
    const voter = new Voter();
    voter.newKey();
    const req = makeCast(world, voter, { seq: 1 });
    expectError(await cast(req), 403, 'not_in_roster');
    expectError(await cast({ ...req, tc: bytesToB64u(randomBytes(32)) }), 403, 'not_in_roster');
  });

  it('3: a revoked or unknown credential -> 403 credential_not_active', async () => {
    const voter = await freshVoter();
    const old = voter.key;
    voter.newKey();
    await addRosterKey(pine, voter.rosterBody(ELECTION)); // revokes `old`
    const req = makeCast(world, voter, { seq: 1 });
    expectError(await cast(signCast(voter, req, { key: old })), 403, 'credential_not_active');
    const stranger = new Voter(voter.alias);
    stranger.newKey();
    expectError(await cast(makeCast(world, stranger, { seq: 1 })), 403, 'credential_not_active');
    expectOk(await cast(req));
  });

  // ---- step 4 ----

  it('4: tc that is not the hash of the ballot -> 400 tc_mismatch (before the signature)', async () => {
    const voter = await freshVoter();
    const req = makeCast(world, voter, { seq: 1 });
    expectError(await cast({ ...req, tc: bytesToB64u(randomBytes(32)) }), 400, 'tc_mismatch');
    const badSig = { ...req, webauthn: { ...req.webauthn, signature: 'AAAA' } };
    expectError(await cast({ ...badSig, tc: bytesToB64u(randomBytes(32)) }), 400, 'tc_mismatch');
  });

  it('4: an assertion that does not verify -> 403 assertion_invalid (before the proofs)', async () => {
    const voter = await freshVoter();
    const req = makeCast(world, voter, { seq: 1 });
    const variants: CastRequestWire[] = [
      signCast(voter, req, { signSeq: 2 }), // a challenge for another ballot number
      signCast(voter, req, { overrides: { flags: { uv: false } } }),
      signCast(voter, req, { overrides: { flags: { up: false } } }),
      signCast(voter, req, { overrides: { origin: 'https://evil.example.test' } }),
      signCast(voter, req, { overrides: { rpId: 'evil.example.test' } }),
      signCast(voter, req, { overrides: { crossOrigin: true } }),
      signCast(voter, req, { overrides: { type: 'webauthn.create' } }),
      { ...req, webauthn: { ...req.webauthn, signature: bytesToB64u(randomBytes(70)) } },
    ];
    for (const v of variants) expectError(await cast(v), 403, 'assertion_invalid');
    // A bad proof does not change the answer: the signature step comes first.
    const bad = clone(req);
    bad.ballot.contests[0]!.selections[0]!.alpha = IDENTITY_POINT;
    expectError(await cast(signCast(voter, bad, { signSeq: 2 })), 403, 'assertion_invalid');
    expectOk(await cast(req));
  });

  // ---- step 5 ----

  it('5: wrong style, bad encoding, a bad proof -> 400 wrong_style / ballot_encoding / proof_invalid', async () => {
    const voter = await freshVoter();
    const req = makeCast(world, voter, { seq: 1 });
    const reordered = clone(req);
    reordered.ballot.contests.reverse();
    expectError(await cast(signCast(voter, reordered)), 400, 'wrong_style');
    const dropped = clone(req);
    dropped.ballot.contests.pop();
    expectError(await cast(signCast(voter, dropped)), 400, 'wrong_style');
    const restyled = clone(req);
    restyled.ballot.styleId = 'style-other';
    expectError(await cast(signCast(voter, restyled)), 400, 'wrong_style');
    const identity = clone(req);
    identity.ballot.contests[0]!.selections[0]!.alpha = IDENTITY_POINT;
    expectError(await cast(signCast(voter, identity)), 400, 'ballot_encoding');
    const swapped = clone(req);
    const sels = swapped.ballot.contests[0]!.selections;
    [sels[0]!.proof01, sels[1]!.proof01] = [sels[1]!.proof01, sels[0]!.proof01];
    expectError(await cast(signCast(voter, swapped)), 400, 'proof_invalid');
    // Proofs are bound to the alias: another voter's ballot cannot be re-signed and cast.
    const other = new Voter();
    other.newKey();
    const foreign = makeCast(world, other, { seq: 1 });
    expectError(
      await cast(signCast(voter, { ...foreign, alias: voter.alias })),
      400,
      'proof_invalid',
    );
    expectOk(await cast(req));
  });

  // ---- step 6 ----

  it('6: replay of the same (alias, seq, tc) -> the stored confirmation, byte for byte', async () => {
    const voter = await freshVoter();
    const req = makeCast(world, voter, { seq: 1 });
    const first = await cast(req);
    expectOk(first);
    world.clock.ms = T0 + 60_000;
    const again = await cast(req);
    expectOk(again);
    assert.equal(again.body, first.body);
    const { rows } = await pine.pool.query(
      'SELECT count(*)::int AS n FROM ballots WHERE alias = $1',
      [voter.alias],
    );
    assert.equal(rows[0]?.n, 1);
  });

  it('6: same (alias, seq), different tc -> 409 equivocation and an alert', async () => {
    const voter = await freshVoter();
    const first = makeCast(world, voter, { seq: 1 });
    expectOk(await cast(first));
    const second = makeCast(world, voter, { seq: 1 });
    expectError(await cast(second), 409, 'equivocation');
    const { rows } = await pine.pool.query<{ body: Record<string, unknown> }>(
      "SELECT body FROM alerts WHERE kind = 'equivocation' AND body->>'alias' = $1",
      [voter.alias],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.body.tcStored, first.tc);
    assert.equal(rows[0]?.body.tcSubmitted, second.tc);
    assert.equal(rows[0]?.body.observer, 'pine');
    // Again: the same 409, the alert is not duplicated.
    expectError(await cast(second), 409, 'equivocation');
    const again = await pine.pool.query(
      "SELECT 1 FROM alerts WHERE kind = 'equivocation' AND body->>'alias' = $1",
      [voter.alias],
    );
    assert.equal(again.rows.length, 1);
    // Fresh encryptions for the same (alias, seq) have new tcs: still ONE alert (THREAT_MODEL S33).
    for (let i = 0; i < 3; i++) {
      expectError(await cast(makeCast(world, voter, { seq: 1 })), 409, 'equivocation');
    }
    const still = await pine.pool.query(
      "SELECT 1 FROM alerts WHERE kind = 'equivocation' AND body->>'alias' = $1",
      [voter.alias],
    );
    assert.equal(still.rows.length, 1);
  });

  it('6: a recorded equivocation alert spends the visitor cast budget (stored rows)', async () => {
    // A visitor-wide cast budget of 3 stored rows per county (VISITOR_TOTAL_LIMITS.cast is 300).
    // Production web mode, with the dev origin so the virtual passkey's assertions verify.
    const prodWorld: World = {
      ...world,
      cfg: { ...world.cfg, web: { ...world.cfg.web, production: world.cfg.web.dev } },
    };
    const hosted = await startVotingTier(prodWorld, 'pine', {
      reset: false,
      env: { VS_WEB_MODE: 'production', RATE_LIMIT_MULTIPLIER: '1' },
      extensions: (ctx) => [
        createVotingExtension(ctx, {
          rosterReceiver: false,
          visitorLimits: { cast: { max: 3, windowMs: 600_000 } },
        }),
      ],
    });
    let n = 0;
    const visitor = () => ({ 'cf-connecting-ip': `2001:db8:${(n++).toString(16)}::1` });
    try {
      const voters = [await freshVoter(), await freshVoter()];
      // Two stored ballots spend 2 of the 3.
      for (const v of voters) {
        expectOk(await post(hosted.app, '/ballots', makeCast(world, v, { seq: 1 }), visitor()));
      }
      // One recorded equivocation alert spends the third ...
      expectError(
        await post(hosted.app, '/ballots', makeCast(world, voters[0]!, { seq: 1 }), visitor()),
        409,
        'equivocation',
      );
      // ... so the next cast of any kind is refused by the budget before the intake runs.
      const stranger = new Voter(); // a key that is in no roster
      stranger.newKey();
      const blocked = makeCast(world, stranger, { seq: 1 });
      expectError(await post(hosted.app, '/ballots', blocked, visitor()), 429, 'rate_limited');
      // A local caller (the simulator) is not in the visitors' bucket.
      expectError(await post(hosted.app, '/ballots', blocked), 403, 'not_in_roster');
    } finally {
      await hosted.close();
    }
  });

  it('6: a retry of a STORED ballot after the window ended or the key was replaced is a replay', async () => {
    const voter = await freshVoter();
    const req = makeCast(world, voter, { seq: 1 });
    const first = await cast(req);
    expectOk(first);
    // The first answer was lost; the retry arrives after closesAt: the stored confirmation.
    world.clock.ms = Date.parse('2026-12-08T00:00:01.000Z');
    const late = await cast(req);
    expectOk(late);
    assert.equal(late.body, first.body);
    // A NEW ballot at that time is still refused.
    expectError(await cast(makeCast(world, voter, { seq: 2 })), 409, 'outside_window');
    world.clock.ms = T0;
    // The key was replaced meanwhile: the retry still gets the stored confirmation ...
    voter.newKey();
    await addRosterKey(pine, voter.rosterBody(ELECTION));
    const replaced = await cast(req);
    expectOk(replaced);
    assert.equal(replaced.body, first.body);
    // ... but a new ballot signed by the old key is not accepted.
    const oldKey = voter.keys[0]!;
    const stale = signCast(voter, makeCast(world, voter, { seq: 2 }), { key: oldKey });
    expectError(await cast(stale), 403, 'credential_not_active');
  });

  it('6: a spoiled tc -> 409 spoiled; the same tc under another seq -> 409 duplicate_tc', async () => {
    const voter = await freshVoter();
    const audited = makeCast(world, voter, { seq: 1 });
    expectOk(await post(pine.app, '/ballots/spoiled', signSpoil(voter, audited)));
    expectError(await cast(audited), 409, 'spoiled');
    const req = makeCast(world, voter, { seq: 1 });
    expectOk(await cast(req));
    expectError(await cast(signCast(voter, { ...req, seq: 2 })), 409, 'duplicate_tc');
  });

  it('6: seq != last + 1 -> 409 out_of_order', async () => {
    const voter = await freshVoter();
    expectError(await cast(makeCast(world, voter, { seq: 2 })), 409, 'out_of_order');
    expectOk(await cast(makeCast(world, voter, { seq: 1 })));
    expectError(await cast(makeCast(world, voter, { seq: 3 })), 409, 'out_of_order');
    expectOk(await cast(makeCast(world, voter, { seq: 2 })));
  });

  it('6: seq above BALLOT_SEQ_LIMIT -> 409 revote_limit', async () => {
    const limited = await startVotingTier(world, 'pine', {
      reset: false,
      env: { BALLOT_SEQ_LIMIT: '2', RATE_LIMIT_MULTIPLIER: '1000' },
    });
    try {
      const voter = await freshVoter();
      expectOk(await cast(makeCast(world, voter, { seq: 1 }), limited));
      expectOk(await cast(makeCast(world, voter, { seq: 2 }), limited));
      expectError(await cast(makeCast(world, voter, { seq: 3 }), limited), 409, 'revote_limit');
      expectError(await cast(makeCast(world, voter, { seq: 4 }), limited), 409, 'out_of_order');
    } finally {
      await limited.close();
    }
  });

  it('6: a key revoked between the roster check and the commit -> 403 credential_not_active', async () => {
    const voter = await freshVoter();
    const req = makeCast(world, voter, { seq: 1 });
    revokeHook = async () => {
      voter.newKey();
      await addRosterKey(pine, voter.rosterBody(ELECTION));
    };
    expectError(await cast(req), 403, 'credential_not_active');
    assert.equal(revokeHook, null, 'the hook ran');
    const { rows } = await pine.pool.query('SELECT 1 FROM ballots WHERE alias = $1', [voter.alias]);
    assert.equal(rows.length, 0);
    expectOk(await cast(makeCast(world, voter, { seq: 1 })));
  });

  it('a re-vote is stored with seq 2 and its confirmation verifies', async () => {
    const voter = await freshVoter();
    expectOk(await cast(makeCast(world, voter, { seq: 1 })));
    world.clock.ms = T0 + 1234;
    const res = await cast(makeCast(world, voter, { seq: 2 }));
    const signed = expectOk(res) as SignedConfirmation;
    assert.equal(signed.confirmation.seq, 2);
    assert.equal(signed.confirmation.receivedAt, new Date(T0 + 1234).toISOString());
    assert.ok(
      verifyConfirmationSignature(
        signed.confirmation,
        signed.signature,
        pine.ctx.identity.publicKeyB64u,
      ),
    );
  });
});
