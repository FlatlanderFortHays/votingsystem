// castToAllTiers: parallel identical sends, retries, refusals, mismatches and their reports.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  AbortedError,
  BROWSER_RETRY,
  buildCastRequest,
  castToAllTiers,
  loadBallotContext,
  prepareBallot,
  SIMULATOR_RETRY,
  type BallotContext,
  type LineState,
  type TierLine,
  type TierRole,
} from '../src/index.js';
import {
  COUNTY,
  ELECTION,
  fakeSign,
  json,
  makeWorld,
  PINE_CHOICES,
  signConfirmationAs,
  TOKEN,
  type World,
} from './fixtures.js';

let ctx: BallotContext;
before(async () => {
  ctx = await loadBallotContext(makeWorld().env, {
    countyId: COUNTY,
    electionId: ELECTION,
    token: TOKEN,
  });
});

async function request() {
  const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
  return buildCastRequest(p, await fakeSign('c'.repeat(30))());
}

const casts = (w: World, tierId?: string) =>
  w.requests.filter((r) => r.path === '/ballots' && (tierId === undefined || r.tierId === tierId));
const reportsTo = (w: World) =>
  w.requests
    .filter((r) => r.path === '/alerts/mismatch')
    .map((r) => r.tierId)
    .sort();
const states = (lines: Record<TierRole, TierLine>): Record<TierRole, LineState> => ({
  county: lines.county.state,
  state: lines.state.state,
  federal: lines.federal.state,
});

describe('castToAllTiers', () => {
  test('all three confirm: identical bytes to every tier, updates, no reports', async () => {
    const w = makeWorld();
    const req = await request();
    const updates: Record<TierRole, LineState>[] = [];
    const out = await castToAllTiers(w.env, req, {
      schedule: BROWSER_RETRY,
      onUpdate: (l) => updates.push(states(l)),
    });
    assert.equal(out.allConfirmed, true);
    assert.deepEqual(states(out.lines), {
      county: 'confirmed',
      state: 'confirmed',
      federal: 'confirmed',
    });
    assert.deepEqual(out.reports, []);
    const sent = casts(w);
    assert.deepEqual(sent.map((r) => r.tierId).sort(), ['aurora', 'federal', 'pine']);
    assert.equal(new Set(sent.map((r) => r.body)).size, 1);
    assert.equal(sent[0]!.body, JSON.stringify(req));
    for (const role of ['county', 'state', 'federal'] as const) {
      const line = out.lines[role];
      assert.equal(line.attempt, 1);
      assert.equal(line.signed?.confirmation.tc, req.tc);
      assert.equal(line.boardSeq, line.signed?.confirmation.boardSeq);
    }
    assert.equal(out.lines.state.tierId, 'aurora');
    assert.ok(updates.length >= 6); // sending + confirmed per tier
    assert.deepEqual(updates.at(-1), {
      county: 'confirmed',
      state: 'confirmed',
      federal: 'confirmed',
    });
  });

  test('a tier answering 503 twice is retried with the same bytes, then confirms', async () => {
    const w = makeWorld();
    let fails = 2;
    w.override = (r) =>
      r.tierId === 'aurora' && r.path === '/ballots' && fails-- > 0
        ? json(503, { error: 'election_not_open_yet' })
        : undefined;
    const seen: LineState[] = [];
    const req = await request();
    const out = await castToAllTiers(w.env, req, {
      schedule: BROWSER_RETRY,
      onUpdate: (l) => seen.push(l.state.state),
    });
    assert.equal(out.allConfirmed, true);
    assert.equal(out.lines.state.attempt, 3);
    assert.deepEqual(w.sleeps, [1000, 2000]);
    const sent = casts(w, 'aurora');
    assert.equal(sent.length, 3);
    assert.equal(new Set(sent.map((r) => r.body)).size, 1);
    assert.ok(seen.includes('retrying'));
    assert.equal(out.lines.state.problem, null);
  });

  test('429 honours retry-after', async () => {
    const w = makeWorld();
    let fails = 1;
    w.override = (r) =>
      r.tierId === 'federal' && r.path === '/ballots' && fails-- > 0
        ? json(429, { error: 'rate_limited' }, { 'retry-after': '12' })
        : undefined;
    let retryAt: number | null = null;
    const start = w.clock.now;
    const out = await castToAllTiers(w.env, await request(), {
      schedule: BROWSER_RETRY,
      onUpdate: (l) => {
        if (l.federal.state === 'retrying') retryAt = l.federal.nextRetryAt;
      },
    });
    assert.equal(out.allConfirmed, true);
    assert.deepEqual(w.sleeps, [12_000]);
    assert.equal(retryAt, start + 12_000);
  });

  test('a 4xx is final: refused with the tier code, not retried', async () => {
    const w = makeWorld();
    w.override = (r) =>
      r.tierId === 'pine' && r.path === '/ballots'
        ? json(409, { error: 'out_of_order' })
        : undefined;
    const out = await castToAllTiers(w.env, await request(), { schedule: BROWSER_RETRY });
    assert.equal(out.allConfirmed, false);
    assert.equal(out.lines.county.state, 'refused');
    assert.equal(out.lines.county.problem?.code, 'out_of_order');
    assert.equal(casts(w, 'pine').length, 1);
    assert.deepEqual(out.reports, []);
  });

  test('a wrong tc is a mismatch, reported only to the tiers that confirmed', async () => {
    const w = makeWorld();
    const req = await request();
    const other = `${'B'.repeat(42)}E`;
    w.override = (r) => {
      if (r.path !== '/ballots') return undefined;
      if (r.tierId === 'aurora') {
        return json(
          200,
          signConfirmationAs({
            tier: 'aurora',
            electionId: ELECTION,
            countyId: COUNTY,
            alias: req.alias,
            seq: 1,
            tc: other,
            boardSeq: 40,
            receivedAt: '2026-12-02T10:00:00.000Z',
          }),
        );
      }
      if (r.tierId === 'federal') return json(409, { error: 'election_closed' });
      return undefined;
    };
    const reported: string[] = [];
    const out = await castToAllTiers(w.env, req, {
      schedule: BROWSER_RETRY,
      onReport: (r) => reported.push(`${r.accused}->${r.to}:${r.outcome}`),
    });
    assert.equal(out.allConfirmed, false);
    assert.deepEqual(states(out.lines), {
      county: 'confirmed',
      state: 'mismatch',
      federal: 'refused',
    });
    assert.equal(out.lines.state.problem?.code, 'tc_mismatch');
    assert.equal(out.lines.state.signed?.confirmation.tc, other);
    assert.deepEqual(reportsTo(w), ['pine']);
    assert.deepEqual(reported, ['state->county:recorded']);
    assert.deepEqual(out.reports, [
      { accused: 'state', to: 'county', outcome: 'recorded', code: null },
    ]);
    const body = JSON.parse(w.requests.find((r) => r.path === '/alerts/mismatch')!.body!) as Record<
      string,
      unknown
    >;
    assert.deepEqual(body.claim, {
      electionId: ELECTION,
      countyId: COUNTY,
      alias: req.alias,
      seq: 1,
      tc: req.tc,
    });
    assert.deepEqual(Object.keys(body).sort(), ['claim', 'reported']);
  });

  test('a bad signature is reported (the tiers refuse the evidence)', async () => {
    const w = makeWorld();
    w.override = (r) => {
      if (r.path === '/ballots' && r.tierId === 'federal') {
        // federal's answer signed with the state's key: fails federal's pinned key
        const req = JSON.parse(r.body!) as { alias: string; tc: string };
        return json(
          200,
          signConfirmationAs(
            {
              tier: 'federal',
              electionId: ELECTION,
              countyId: COUNTY,
              alias: req.alias,
              seq: 1,
              tc: req.tc,
              boardSeq: 5,
              receivedAt: '2026-12-02T10:00:00.000Z',
            },
            'aurora',
          ),
        );
      }
      return undefined;
    };
    const out = await castToAllTiers(w.env, await request(), { schedule: BROWSER_RETRY });
    assert.equal(out.lines.federal.state, 'mismatch');
    assert.equal(out.lines.federal.problem?.code, 'bad_signature');
    assert.deepEqual(reportsTo(w), ['aurora', 'pine']);
    assert.deepEqual(
      out.reports.map((r) => `${r.accused}->${r.to}:${r.outcome}:${r.code}`).sort(),
      ['federal->county:refused:evidence_invalid', 'federal->state:refused:evidence_invalid'],
    );
  });

  test('a malformed 2xx is a mismatch without evidence: nothing is sent', async () => {
    const w = makeWorld();
    w.override = (r) =>
      r.path === '/ballots' && r.tierId === 'pine' ? json(200, { hello: 'world' }) : undefined;
    const out = await castToAllTiers(w.env, await request(), { schedule: BROWSER_RETRY });
    assert.equal(out.lines.county.state, 'mismatch');
    assert.equal(out.lines.county.problem?.code, 'malformed');
    assert.equal(out.lines.county.signed, null);
    assert.deepEqual(reportsTo(w), []);
    assert.deepEqual(out.reports.map((r) => `${r.to}:${r.outcome}`).sort(), [
      'federal:no_evidence',
      'state:no_evidence',
    ]);
  });

  test('SIMULATOR_RETRY gives up after 8 sends', async () => {
    const w = makeWorld();
    w.override = (r) =>
      r.path === '/ballots' && r.tierId === 'federal'
        ? json(500, { error: 'internal' })
        : undefined;
    const out = await castToAllTiers(w.env, await request(), { schedule: SIMULATOR_RETRY });
    assert.equal(out.lines.federal.state, 'gave_up');
    assert.equal(out.lines.federal.attempt, 8);
    assert.equal(out.lines.federal.problem?.code, 'internal');
    assert.equal(casts(w, 'federal').length, 8);
    assert.deepEqual(w.sleeps, [500, 1000, 2000, 4000, 8000, 8000, 8000]);
    assert.equal(out.allConfirmed, false);
  });

  test('network failures and timeouts are retried', async () => {
    const w = makeWorld();
    let n = 0;
    w.override = (r) => {
      if (r.path === '/ballots' && r.tierId === 'pine' && n++ === 0) throw new TypeError('down');
      return undefined;
    };
    const out = await castToAllTiers(w.env, await request(), { schedule: BROWSER_RETRY });
    assert.equal(out.allConfirmed, true);
    assert.equal(out.lines.county.attempt, 2);
  });

  test('abort rejects with AbortedError', async () => {
    const w = makeWorld();
    w.override = (r) =>
      r.path === '/ballots' && r.tierId === 'aurora' ? json(503, { error: 'busy' }) : undefined;
    const ac = new AbortController();
    w.env.sleep = (_ms, signal) =>
      new Promise((_resolve, reject) => {
        if (signal?.aborted === true) reject(new AbortedError());
        signal?.addEventListener('abort', () => reject(new AbortedError()), { once: true });
      });
    const p = castToAllTiers(w.env, await request(), {
      schedule: BROWSER_RETRY,
      signal: ac.signal,
      onUpdate: (l) => {
        if (l.state.state === 'retrying') ac.abort();
      },
    });
    await assert.rejects(p, AbortedError);
    const done = new AbortController();
    done.abort();
    await assert.rejects(
      castToAllTiers(w.env, await request(), { schedule: BROWSER_RETRY, signal: done.signal }),
      AbortedError,
    );
  });

  test('an abort after every line is final still returns the confirmed outcome', async () => {
    const w = makeWorld();
    const ac = new AbortController();
    let finals = 0;
    const out = await castToAllTiers(w.env, await request(), {
      schedule: BROWSER_RETRY,
      signal: ac.signal,
      onUpdate: (l) => {
        // The moment the last line turns confirmed, the caller is interrupted.
        finals = [l.county, l.state, l.federal].filter((x) => x.state === 'confirmed').length;
        if (finals === 3) ac.abort();
      },
    });
    assert.equal(ac.signal.aborted, true);
    assert.equal(out.allConfirmed, true);
  });
});
