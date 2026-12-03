// postSpoiled, checkVote, the receipt and runVote.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  ballotSync,
  BallotSyncError,
  BROWSER_RETRY,
  buildCastRequest,
  buildReceipt,
  buildSpoilRequest,
  castToAllTiers,
  checkVote,
  loadBallotContext,
  parseReceipt,
  postSpoiled,
  prepareBallot,
  receiptFileName,
  receiptJson,
  runVote,
  SIMULATOR_RETRY,
  spoilChallengeFor,
  verifyReceipt,
  type BallotContext,
  type VoteDriver,
} from '../src/index.js';
import {
  CFG,
  COUNTY,
  ELECTION,
  fakeCreate,
  fakeSign,
  json,
  makeWorld,
  PINE_CHOICES,
  signConfirmationAs,
  TOKEN,
  type World,
} from './fixtures.js';

const who = { countyId: COUNTY, electionId: ELECTION, token: TOKEN };

/** The audit's signed spoil request for `p` (a fake assertion: the fake tiers do not verify it). */
async function spoilOf(p: ReturnType<typeof prepareBallot>) {
  return buildSpoilRequest(p, await fakeSign('s'.repeat(30))());
}
let ctx: BallotContext;
before(async () => {
  ctx = await loadBallotContext(makeWorld().env, who);
});

async function castIn(w: World, seq = 1) {
  const p = prepareBallot(ctx, { seq, choices: PINE_CHOICES });
  const req = buildCastRequest(p, await fakeSign('c'.repeat(30))());
  const out = await castToAllTiers(w.env, req, { schedule: BROWSER_RETRY });
  return { p, out };
}

describe('postSpoiled', () => {
  test('the spoil challenge and request: signed, the ciphertexts, never the secrets', async () => {
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    const challenge = spoilChallengeFor(p);
    assert.equal(challenge.length, 32);
    assert.notDeepEqual(challenge, spoilChallengeFor({ ...p, alias: 'AQECAwQFBgcICQoLDA0ODw' }));
    const req = await spoilOf(p);
    assert.deepEqual(Object.keys(req).sort(), [
      'alias',
      'ballot',
      'countyId',
      'electionId',
      'tc',
      'webauthn',
    ]);
    assert.equal(req.tc, p.tc);
    assert.ok(!JSON.stringify(req).includes('"secrets"'));
    for (const c of p.secrets.contests) {
      for (const sel of c.selections) assert.ok(!JSON.stringify(req).includes(sel.r));
    }
  });

  test('posts the identical signed request to all three in parallel', async () => {
    const w = makeWorld();
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    const spoil = await spoilOf(p);
    const lines = await postSpoiled(w.env, spoil, { schedule: BROWSER_RETRY });
    for (const role of ['county', 'state', 'federal'] as const) {
      assert.equal(lines[role].state, 'spoiled');
      assert.ok(lines[role].boardSeq !== null);
    }
    const sent = w.requests.filter((r) => r.path === '/ballots/spoiled');
    assert.deepEqual(sent.map((r) => r.tierId).sort(), ['aurora', 'federal', 'pine']);
    assert.equal(new Set(sent.map((r) => r.body)).size, 1, 'identical bytes');
    for (const r of sent) {
      assert.deepEqual(JSON.parse(r.body!), spoil);
    }
    // a spoiled tc can no longer be cast
    const req = buildCastRequest(p, await fakeSign('c'.repeat(30))());
    const out = await castToAllTiers(w.env, req, { schedule: BROWSER_RETRY });
    assert.equal(out.lines.county.state, 'refused');
    assert.equal(out.lines.county.problem?.code, 'spoiled');
  });

  test('retries a 5xx, refuses a 4xx', async () => {
    const w = makeWorld();
    let n = 1;
    w.override = (r) => {
      if (r.path !== '/ballots/spoiled') return undefined;
      if (r.tierId === 'federal' && n-- > 0) return json(502, {});
      if (r.tierId === 'aurora') return json(409, { error: 'already_cast' });
      return undefined;
    };
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    const lines = await postSpoiled(w.env, await spoilOf(p), { schedule: BROWSER_RETRY });
    assert.equal(lines.federal.state, 'spoiled');
    assert.equal(lines.federal.attempt, 2);
    assert.equal(lines.state.state, 'refused');
    assert.equal(lines.state.problem?.code, 'already_cast');
    assert.equal(lines.county.state, 'spoiled');
  });
});

describe('checkVote', () => {
  test('active, then superseded after a re-vote', async () => {
    const w = makeWorld();
    const first = await castIn(w, 1);
    let check = await checkVote(w.env, { countyId: COUNTY, tc: first.p.tc });
    for (const role of ['county', 'state', 'federal'] as const) {
      assert.equal(check[role].state, 'active');
      assert.equal(check[role].seq, 1);
    }
    await castIn(w, 2);
    check = await checkVote(w.env, { countyId: COUNTY, tc: first.p.tc });
    assert.equal(check.county.state, 'superseded');
    assert.equal(check.federal.state, 'superseded');
    // no session is sent
    assert.ok(
      w.requests
        .filter((r) => r.path.startsWith('/ballots/') && r.method === 'GET')
        .every((r) => r.headers.authorization === undefined),
    );
  });

  test('spoiled, not found, invalid signature, unreachable', async () => {
    const w = makeWorld();
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    await postSpoiled(w.env, await spoilOf(p), { schedule: BROWSER_RETRY });
    let check = await checkVote(w.env, { countyId: COUNTY, tc: p.tc });
    assert.equal(check.state.state, 'spoiled');

    const q = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    check = await checkVote(w.env, { countyId: COUNTY, tc: q.tc });
    assert.equal(check.county.state, 'not_found');

    const w2 = makeWorld();
    const cast = await castIn(w2, 1);
    w2.override = (r) => {
      if (r.method !== 'GET' || !r.path.startsWith('/ballots/')) return undefined;
      if (r.tierId === 'aurora') {
        // a valid-looking answer whose confirmation is signed by another tier's key
        const c = cast.out.lines.state.signed!.confirmation;
        return json(200, {
          format: 'vs-ballot-check/v1',
          tier: 'aurora',
          tc: c.tc,
          electionId: ELECTION,
          countyId: COUNTY,
          status: 'active',
          confirmation: signConfirmationAs(c, 'pine'),
          boardSeq: c.boardSeq,
        });
      }
      if (r.tierId === 'federal') throw new TypeError('down');
      return json(200, { nonsense: true });
    };
    check = await checkVote(w2.env, { countyId: COUNTY, tc: cast.p.tc });
    assert.equal(check.state.state, 'invalid');
    assert.equal(check.state.problem, 'bad_signature');
    assert.equal(check.federal.state, 'unreachable');
    assert.equal(check.county.state, 'invalid');
    await assert.rejects(checkVote(w2.env, { countyId: COUNTY, tc: 'not-a-tc' }), RangeError);
  });
});

describe('the receipt', () => {
  test('build, serialise, parse and verify; never the choice', async () => {
    const w = makeWorld();
    const { p, out } = await castIn(w, 1);
    const receipt = buildReceipt(p, out.lines, new Date('2026-12-02T10:05:00.000Z'));
    assert.equal(receipt.format, 'vs-receipt/v1');
    assert.equal(receipt.trackingCode, p.trackingCode);
    assert.equal(receiptFileName(receipt), `vs-receipt-${ELECTION}-${COUNTY}-1.json`);
    const text = receiptJson(receipt);
    assert.ok(text.endsWith('}\n'));
    for (const contest of ctx.contests) {
      for (const option of contest.options) {
        assert.ok(!text.includes(`"${option.optionId}"`), option.optionId);
        assert.ok(!text.includes(option.label), option.label);
      }
    }
    assert.ok(!text.includes('"r"'));
    const parsed = parseReceipt(text);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.ok ? parsed.receipt : null, receipt);
    assert.deepEqual(verifyReceipt(CFG, receipt), { ok: true, problems: [] });

    // tampering is caught
    const swapped = {
      ...receipt,
      confirmations: { ...receipt.confirmations, state: receipt.confirmations.county },
    };
    assert.equal(parseReceipt(JSON.stringify(swapped)).ok, false); // two from one tier
    const badCode = {
      ...receipt,
      trackingCode: '0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000',
    };
    assert.deepEqual(verifyReceipt(CFG, badCode).problems, ['tracking_code_mismatch']);
    const forged = {
      ...receipt,
      confirmations: {
        ...receipt.confirmations,
        federal: signConfirmationAs(receipt.confirmations.federal.confirmation, 'aurora'),
      },
    };
    assert.deepEqual(verifyReceipt(CFG, forged).problems, ['federal: bad_signature']);
    assert.deepEqual(parseReceipt('{'), { ok: false, reason: 'not_json' });
    assert.deepEqual(parseReceipt(JSON.stringify({ ...receipt, choice: 'spruce' })), {
      ok: false,
      reason: 'invalid',
    });
  });

  test('needs all three confirmations', async () => {
    const w = makeWorld();
    w.override = (r) =>
      r.path === '/ballots' && r.tierId === 'federal' ? json(409, { error: 'x' }) : undefined;
    const { p, out } = await castIn(w, 1);
    assert.throws(() => buildReceipt(p, out.lines, new Date()), /federal is refused/);
  });
});

describe('runVote', () => {
  const driver = (w: World, over: Partial<VoteDriver> = {}): VoteDriver => ({
    ...who,
    create: fakeCreate('v'.repeat(30)),
    sign: fakeSign('v'.repeat(30)),
    rpId: 'localhost',
    heldKey: () => null,
    choose: () => PINE_CHOICES,
    schedule: SIMULATOR_RETRY,
    keyReadyPollMs: 1000,
    keyReadyTimeoutMs: 30_000,
    ...over,
  });

  test('a fresh voter: key, encrypt, sign, cast to all three', async () => {
    const w = makeWorld();
    const persisted: string[] = [];
    const signed: { rpId: string; ids: readonly string[]; len: number }[] = [];
    const result = await runVote(
      w.env,
      driver(w, {
        onKeyCreated: async (id) => {
          persisted.push(id);
          assert.equal(w.requests.filter((r) => r.path === '/ballots').length, 0);
        },
        sign: async (i) => {
          signed.push({ rpId: i.rpId, ids: i.allowCredentialIds, len: i.challenge.length });
          return fakeSign('v'.repeat(30))();
        },
      }),
    );
    assert.equal(result.kind, 'cast');
    if (result.kind !== 'cast') return;
    assert.equal(result.outcome.allConfirmed, true);
    assert.equal(result.seq, 1);
    assert.deepEqual(persisted, ['v'.repeat(30)]);
    assert.deepEqual(signed, [{ rpId: 'localhost', ids: ['v'.repeat(30)], len: 32 }]);
    assert.deepEqual(
      w.requests
        .map((r) => `${r.tierId} ${r.method} ${r.path.split('?')[0]}`)
        .slice(0, 6)
        .sort(),
      [
        'aurora GET /ballots',
        'federal GET /ballots',
        'federal GET /elections/e1',
        'pine GET /me/ballot',
        'pine POST /me/voting-key/options',
        'pine POST /me/voting-key/verify',
      ],
    );
  });

  /** A seq-1 ballot stored only at the tiers that `refuse` does not refuse. */
  async function partlyCast(w: World, refuse: readonly string[]) {
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    const req = buildCastRequest(p, await fakeSign('v'.repeat(30))());
    w.override = (r) =>
      r.path === '/ballots' && refuse.includes(r.tierId) ? json(409, { error: 'nope' }) : undefined;
    const out = await castToAllTiers(w.env, req, { schedule: SIMULATOR_RETRY });
    assert.equal(out.allConfirmed, false);
    w.override = null;
    w.keysEver = 1;
    w.votingKeys.push({ credentialId: 'v'.repeat(30), boardSeq: 3, ready: true });
    return p;
  }

  const castsOf = (w: World) =>
    w.requests
      .filter((r) => r.method === 'POST' && r.path === '/ballots')
      .map((r) => `${r.tierId}:${(JSON.parse(r.body!) as { tc: string }).tc}`);

  test('a ballot the county missed is completed first, never re-encrypted (no equivocation)', async () => {
    const w = makeWorld();
    const p = await partlyCast(w, ['pine']);
    const before = castsOf(w).length;
    const result = await runVote(w.env, driver(w, { heldKey: (a) => a[0] ?? null }));
    assert.equal(result.kind, 'already_voted');
    if (result.kind !== 'already_voted') return;
    assert.deepEqual(result.last, { seq: 1, tc: p.tc });
    for (const role of ['county', 'state', 'federal'] as const) {
      assert.equal(result.check[role].state, 'active', role);
    }
    // Only the stored request was re-sent: every cast since carries the original tc.
    const resent = castsOf(w).slice(before);
    assert.ok(resent.length >= 1);
    assert.ok(
      resent.every((x) => x.endsWith(`:${p.tc}`)),
      resent.join(', '),
    );
    assert.ok(resent.some((x) => x.startsWith('pine:')));
  });

  test('a ballot only the county stored is completed at the state and federal', async () => {
    const w = makeWorld();
    const p = await partlyCast(w, ['aurora', 'federal']);
    const result = await runVote(w.env, driver(w, { heldKey: (a) => a[0] ?? null }));
    assert.equal(result.kind, 'already_voted');
    for (const tierId of ['pine', 'aurora', 'federal']) {
      assert.deepEqual(
        (w.ballots.get(tierId) ?? []).map((b) => [b.seq, b.tc]),
        [[1, p.tc]],
        tierId,
      );
    }
  });

  test('ballotSync: in sync, behind, conflict', () => {
    const a = { seq: 1, tc: 'A'.repeat(43) };
    const b = { seq: 1, tc: `${'B'.repeat(42)}E` };
    assert.deepEqual(ballotSync({ county: null, state: null, federal: null }), {
      kind: 'in_sync',
      newest: null,
    });
    assert.deepEqual(ballotSync({ county: a, state: a, federal: a }), {
      kind: 'in_sync',
      newest: a,
    });
    assert.deepEqual(ballotSync({ county: null, state: a, federal: a }), {
      kind: 'behind',
      seq: 1,
      lagging: ['county'],
    });
    assert.deepEqual(ballotSync({ county: { seq: 2, tc: b.tc }, state: a, federal: null }), {
      kind: 'behind',
      seq: 2,
      lagging: ['state', 'federal'],
    });
    assert.deepEqual(ballotSync({ county: a, state: b, federal: a }), { kind: 'conflict', seq: 1 });
  });

  test('two different ballots under one number: runVote refuses (ballot_conflict)', async () => {
    const w = makeWorld();
    await partlyCast(w, ['pine']);
    // The county holds ANOTHER seq-1 ballot.
    const other = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    w.ballots.set('pine', [
      {
        alias: other.alias,
        seq: 1,
        tc: other.tc,
        boardSeq: 99,
        receivedAt: '2026-12-02T00:00:00.000Z',
      },
    ]);
    await assert.rejects(
      runVote(w.env, driver(w, { heldKey: (a) => a[0] ?? null })),
      (e: unknown) => e instanceof BallotSyncError && e.code === 'ballot_conflict',
    );
  });

  test('already voted: checks the stored ballot instead of casting', async () => {
    const w = makeWorld();
    const first = await runVote(w.env, driver(w));
    assert.equal(first.kind, 'cast');
    const before = w.requests.filter((r) => r.path === '/ballots').length;
    const again = await runVote(w.env, driver(w, { heldKey: (a) => a[0] ?? null }));
    assert.equal(again.kind, 'already_voted');
    if (again.kind !== 'already_voted') return;
    assert.equal(again.last.seq, 1);
    assert.equal(again.check.county.state, 'active');
    assert.equal(again.check.federal.state, 'active');
    assert.equal(w.requests.filter((r) => r.path === '/ballots').length, before);
  });

  test('a key stored at the county but not yet at state and federal: waits, then casts', async () => {
    const w = makeWorld();
    w.rosterNotStored = true;
    w.notReadyPolls = 2;
    const result = await runVote(w.env, driver(w));
    assert.equal(result.kind, 'cast');
    assert.deepEqual(w.sleeps.slice(0, 2), [1000, 1000]);
    if (result.kind === 'cast') assert.equal(result.outcome.allConfirmed, true);
  });

  test('a held ready key is reused; setup errors are retried', async () => {
    const w = makeWorld();
    w.votingKeys.push({ credentialId: 'h'.repeat(30), boardSeq: 3, ready: true });
    w.keysEver = 1;
    let fails = 1;
    w.override = (r) =>
      r.tierId === 'federal' && r.path.startsWith('/elections/') && fails-- > 0
        ? json(503, { error: 'unavailable' })
        : undefined;
    const result = await runVote(
      w.env,
      driver(w, { heldKey: (a) => (a.includes('h'.repeat(30)) ? 'h'.repeat(30) : null) }),
    );
    assert.equal(result.kind, 'cast');
    assert.equal(w.requests.filter((r) => r.path.startsWith('/me/voting-key')).length, 0);
    assert.equal(w.sleeps[0], 500);
  });
});
