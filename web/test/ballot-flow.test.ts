// web/src/lib/ballot-flow.ts (Phase 4b spec 5.3): every transition of the ballot page's reducer,
// a sample of the pairs that must leave the state unchanged (the same object), the 'loaded'
// branching, that a cast drops the choices and the ballot randomness, canRevote, the confirmation
// line texts for every line state, the all-three sentence only when all three confirmed, the
// security checklist per step, and the load-error mapping.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ManifestRefusedError,
  TierCallError,
  type AuditOutcome,
  type BallotContext,
  type CheckLine,
  type MismatchReport,
  type PreparedBallot,
  type SpoilLine,
  type TierLine,
  type TierRole,
} from '@vs/voting-client';
import type { MyBallotResponse, Receipt } from '@vs/shared';
import {
  ALL_CONFIRMED_TEXT,
  allConfirmed,
  allConfirmedText,
  ballotFlowReducer,
  canRevote,
  confirmationLineText,
  initialBallotFlow,
  lineStatusText,
  loadFailure,
  readyKeyId,
  reportText,
  SECURITY_CHECK_IDS,
  securityChecklist,
  sendingSpoilLines,
  spoilLineText,
  stepHeading,
  waitingLines,
  withCreatedKey,
  withMyBallot,
  type BallotFlowAction,
  type BallotFlowState,
  type SecurityCheckStatus,
} from '../src/lib/ballot-flow.js';
import { TierNotDeployedError } from '../src/lib/tiers.js';

const TIERS = { county: 'pine', state: 'aurora', federal: 'federal' };
const ALIAS = 'AAECAwQFBgcICQoLDA0ODw';
const TC = 'B'.repeat(42) + 'A';
const TC2 = 'C'.repeat(42) + 'A';
const SECRET_R = 'SECRET-RANDOMNESS-r-scalar';

function ctx(over: Partial<BallotContext> = {}): BallotContext {
  // By default every tier holds the same newest ballot as the county (the in-sync case).
  const newest = over.lastBallot ?? null;
  return {
    tierNewest: { county: newest, state: newest, federal: newest },
    electionId: 'e1',
    countyId: 'pine',
    alias: ALIAS,
    title: 'Test Election',
    opensAt: '2026-12-01T08:00:00.000Z',
    closesAt: '2026-12-31T20:00:00.000Z',
    manifest: {} as BallotContext['manifest'],
    manifestHash: 'H'.repeat(43),
    jointKey: 'J'.repeat(43),
    style: { contests: [] } as unknown as BallotContext['style'],
    contests: [
      {
        contestId: 'president',
        title: 'President',
        options: [
          { optionId: 'team-a', label: 'Team A' },
          { optionId: 'team-b', label: 'Team B' },
        ],
      },
    ],
    nextSeq: 1,
    lastBallot: null,
    votingKeys: [{ credentialId: 'key-1', boardSeq: 7, ready: true }],
    votingKeysLeft: 9,
    seqLimit: null,
    tiers: TIERS,
    ...over,
  };
}

function prepared(seq = 1, tc = TC): PreparedBallot {
  return {
    electionId: 'e1',
    countyId: 'pine',
    alias: ALIAS,
    seq,
    ballot: { fake: 'ballot' } as unknown as PreparedBallot['ballot'],
    tc,
    trackingCode: 'ABCD-'.repeat(12) + 'ABC0',
    choices: { president: 'team-a' },
    choiceLabel: 'Team A',
    secrets: {
      contests: [
        { contestId: 'president', selections: [{ optionId: 'team-a', m: 1, r: SECRET_R }] },
      ],
    } as unknown as PreparedBallot['secrets'],
  };
}

function line(role: TierRole, over: Partial<TierLine> = {}): TierLine {
  return {
    role,
    tierId: TIERS[role],
    state: 'confirmed',
    attempt: 1,
    nextRetryAt: null,
    boardSeq: 42,
    signed: null,
    problem: null,
    ...over,
  };
}

function lines(
  states: Partial<Record<TierRole, Partial<TierLine>>> = {},
): Record<TierRole, TierLine> {
  return {
    county: line('county', states.county),
    state: line('state', states.state),
    federal: line('federal', states.federal),
  };
}

function checkLines(state: CheckLine['state'] = 'active'): Record<TierRole, CheckLine> {
  const one = (role: TierRole): CheckLine => ({
    role,
    tierId: TIERS[role],
    state,
    seq: 1,
    boardSeq: 9,
    problem: null,
  });
  return { county: one('county'), state: one('state'), federal: one('federal') };
}

const AUDIT: AuditOutcome = {
  ok: true,
  reason: null,
  trackingCode: 'X',
  contests: [
    {
      contestId: 'president',
      title: 'President',
      chosenLabel: 'Team A',
      options: [
        { optionId: 'team-a', label: 'Team A', m: 1 },
        { optionId: 'team-b', label: 'Team B', m: 0 },
      ],
    },
  ],
};

const run = (s: BallotFlowState, ...actions: BallotFlowAction[]): BallotFlowState =>
  actions.reduce(ballotFlowReducer, s);

// One state of each step.
const S = {
  loading: initialBallotFlow(),
  blocked: { step: 'blocked', reason: 'load_failed', detail: null, retryable: true },
  blockedFinal: { step: 'blocked', reason: 'closed', detail: null, retryable: false },
  key: {
    step: 'key',
    ctx: ctx({ votingKeys: [] }),
    mode: 'create',
    busy: false,
    error: null,
    resume: null,
  },
  keyWait: { step: 'key_wait', ctx: ctx(), credentialId: 'key-1', resume: null },
  previous: {
    step: 'previous',
    ctx: ctx({ lastBallot: { seq: 1, tc: TC }, nextSeq: 2 }),
    last: { seq: 1, tc: TC },
    check: null,
    checking: false,
  },
  choose: { step: 'choose', ctx: ctx(), seq: 1, choices: {}, error: null },
  review: {
    step: 'review',
    ctx: ctx(),
    seq: 1,
    choices: { president: 'team-a' },
    prepared: prepared(),
    signing: false,
    error: null,
    keyMissing: false,
  },
  audited: {
    step: 'audited',
    ctx: ctx(),
    seq: 1,
    choices: { president: 'team-a' },
    audit: AUDIT,
    spoil: sendingSpoilLines(TIERS),
  },
  casting: {
    step: 'casting',
    ctx: ctx(),
    cast: {
      electionId: 'e1',
      countyId: 'pine',
      alias: ALIAS,
      seq: 1,
      tc: TC,
      trackingCode: 'T',
      choiceLabel: 'Team A',
    },
    lines: waitingLines(TIERS),
  },
} satisfies Record<string, BallotFlowState>;

const finished = (l = lines(), c = ctx()): BallotFlowState => ({
  step: 'finished',
  ctx: c,
  cast: S.casting.cast,
  lines: l,
  reports: [],
  receipt: null,
});

describe('loading', () => {
  it('starts loading', () => {
    assert.deepEqual(initialBallotFlow(), { step: 'loading' });
  });

  it('branches on loaded: previous ballot, ready key, key not ready, no key', () => {
    const last = ctx({ lastBallot: { seq: 2, tc: TC }, nextSeq: 3 });
    assert.deepEqual(run(S.loading, { type: 'loaded', ctx: last }), {
      step: 'previous',
      ctx: last,
      last: { seq: 2, tc: TC },
      check: null,
      checking: false,
    });
    const ready = ctx();
    assert.deepEqual(run(S.loading, { type: 'loaded', ctx: ready }), {
      step: 'choose',
      ctx: ready,
      seq: 1,
      choices: {},
      error: null,
    });
    const waiting = ctx({ votingKeys: [{ credentialId: 'key-2', boardSeq: 8, ready: false }] });
    assert.deepEqual(run(S.loading, { type: 'loaded', ctx: waiting }), {
      step: 'key_wait',
      ctx: waiting,
      credentialId: 'key-2',
      resume: null,
    });
    const none = ctx({ votingKeys: [] });
    assert.deepEqual(run(S.loading, { type: 'loaded', ctx: none }), {
      step: 'key',
      ctx: none,
      mode: 'create',
      busy: false,
      error: null,
      resume: null,
    });
  });

  it('never offers a new ballot while the tiers disagree: sync first, or block on a conflict', () => {
    // The county missed ballot #1 that the state and federal stored (P4B-3).
    const missed = ctx({
      tierNewest: { county: null, state: { seq: 1, tc: TC }, federal: { seq: 1, tc: TC } },
    });
    const sync = run(S.loading, { type: 'loaded', ctx: missed });
    assert.deepEqual(sync, {
      step: 'sync',
      ctx: missed,
      seq: 1,
      lagging: ['county'],
      resending: null,
      error: null,
    });
    assert.equal(stepHeading(sync), 'Finishing your earlier ballot');
    // No choice can be made from there.
    assert.equal(run(sync, { type: 'choose', contestId: 'president', optionId: 'team-a' }), sync);
    assert.equal(run(sync, { type: 'encrypted', prepared: prepared() }), sync);
    const progress = run(sync, { type: 'sync_progress', seq: 1, lines: lines() });
    assert.deepEqual(progress.step === 'sync' && progress.resending?.seq, 1);
    const failed = run(progress, { type: 'sync_failed', message: 'no answer' });
    assert.equal(failed.step === 'sync' && failed.error, 'no answer');
    assert.equal(run(sync, { type: 'sync_retry' }), sync, 'nothing to retry yet');
    assert.deepEqual(run(failed, { type: 'sync_retry' }), { ...sync });
    assert.deepEqual(run(progress, { type: 'synced' }), { step: 'loading' });
    // The county is AHEAD (a ballot the others missed): sync too.
    const ahead = ctx({
      lastBallot: { seq: 2, tc: TC2 },
      nextSeq: 3,
      tierNewest: { county: { seq: 2, tc: TC2 }, state: { seq: 1, tc: TC }, federal: null },
    });
    const s2 = run(S.loading, { type: 'loaded', ctx: ahead });
    assert.equal(s2.step, 'sync');
    assert.deepEqual(s2.step === 'sync' && s2.lagging, ['state', 'federal']);
    // Two different ballots under one number: blocked, not retryable.
    const conflict = ctx({
      lastBallot: { seq: 1, tc: TC },
      tierNewest: { county: { seq: 1, tc: TC }, state: { seq: 1, tc: TC2 }, federal: null },
    });
    assert.deepEqual(run(S.loading, { type: 'loaded', ctx: conflict }), {
      step: 'blocked',
      reason: 'ballot_conflict',
      detail: null,
      retryable: false,
    });
  });

  it('blocks from any step on load_failed, and retries only a retryable block', () => {
    const fail: BallotFlowAction = {
      type: 'load_failed',
      reason: 'signed_out',
      detail: null,
      retryable: false,
    };
    for (const s of [...Object.values(S), finished()]) {
      assert.deepEqual(run(s as BallotFlowState, fail), {
        step: 'blocked',
        reason: 'signed_out',
        detail: null,
        retryable: false,
      });
    }
    assert.deepEqual(run(S.blocked, { type: 'retry_load' }), { step: 'loading' });
    assert.equal(run(S.blockedFinal, { type: 'retry_load' }), S.blockedFinal);
  });
});

describe('the voting key', () => {
  it('goes busy, fails with a message, and continues once created', () => {
    const busy = run(S.key, { type: 'key_started' });
    assert.equal(busy.step === 'key' && busy.busy, true);
    const failed = run(busy, { type: 'key_failed', message: 'nope' });
    assert.ok(failed.step === 'key' && !failed.busy && failed.error === 'nope');
    const again = run(failed, { type: 'key_started' });
    assert.ok(again.step === 'key' && again.error === null);
    const c = ctx({ nextSeq: 1 });
    assert.deepEqual(
      run(busy, { type: 'key_created', credentialId: 'key-1', ready: true, ctx: c }),
      {
        step: 'choose',
        ctx: c,
        seq: 1,
        choices: {},
        error: null,
      },
    );
    assert.deepEqual(
      run(busy, { type: 'key_created', credentialId: 'key-9', ready: false, ctx: c }),
      {
        step: 'key_wait',
        ctx: c,
        credentialId: 'key-9',
        resume: null,
      },
    );
  });

  it('waits for the key, then chooses (keeping a resume)', () => {
    const c = ctx();
    assert.deepEqual(run(S.keyWait, { type: 'key_ready', ctx: c }), {
      step: 'choose',
      ctx: c,
      seq: 1,
      choices: {},
      error: null,
    });
    const resumed: BallotFlowState = {
      ...S.keyWait,
      resume: { seq: 3, choices: { president: 'team-b' } },
    };
    assert.deepEqual(run(resumed, { type: 'key_ready', ctx: c }), {
      step: 'choose',
      ctx: c,
      seq: 3,
      choices: { president: 'team-b' },
      error: null,
    });
  });

  it('replaces the key from review and resumes the same ballot number and choice', () => {
    const replaced = run(
      S.review,
      { type: 'sign_failed', message: 'x', keyMissing: true },
      {
        type: 'replace_key',
      },
    );
    assert.deepEqual(replaced, {
      step: 'key',
      ctx: S.review.ctx,
      mode: 'replace',
      busy: false,
      error: null,
      resume: { seq: 1, choices: { president: 'team-a' } },
    });
    const c = ctx();
    const back = run(replaced, { type: 'key_created', credentialId: 'key-2', ready: true, ctx: c });
    assert.deepEqual(back, {
      step: 'choose',
      ctx: c,
      seq: 1,
      choices: { president: 'team-a' },
      error: null,
    });
    const slow = run(replaced, {
      type: 'key_created',
      credentialId: 'key-2',
      ready: false,
      ctx: c,
    });
    assert.deepEqual(slow.step === 'key_wait' && slow.resume, {
      seq: 1,
      choices: { president: 'team-a' },
    });
  });
});

describe('a previous ballot', () => {
  it('checks, stores the check, and re-votes only when all three list it as active', () => {
    const checking = run(S.previous, { type: 'previous_checking' });
    assert.ok(checking.step === 'previous' && checking.checking);
    const notAll = run(checking, {
      type: 'previous_checked',
      check: { ...checkLines(), state: { ...checkLines().state, state: 'not_found' } },
    });
    assert.ok(notAll.step === 'previous' && !notAll.checking && notAll.check !== null);
    assert.equal(canRevote(notAll), false);
    const c = ctx({ lastBallot: { seq: 1, tc: TC }, nextSeq: 2 });
    assert.equal(run(notAll, { type: 'start_revote', ctx: c }), notAll);
    const ok = run(checking, { type: 'previous_checked', check: checkLines() });
    assert.equal(canRevote(ok), true);
    assert.deepEqual(run(ok, { type: 'start_revote', ctx: c }), {
      step: 'choose',
      ctx: c,
      seq: 2,
      choices: {},
      error: null,
    });
    // Unchecked: no re-vote.
    assert.equal(run(S.previous, { type: 'start_revote', ctx: c }), S.previous);
  });

  it('respects the server seq limit', () => {
    const limited = ctx({ lastBallot: { seq: 20, tc: TC }, nextSeq: 21, seqLimit: 20 });
    const s = run(
      { ...S.previous, ctx: limited, last: { seq: 20, tc: TC } },
      { type: 'previous_checked', check: checkLines() },
    );
    assert.equal(canRevote(s), false);
    assert.equal(run(s, { type: 'start_revote', ctx: limited }), s);
  });
});

describe('choosing and encrypting', () => {
  it('records only a contest and option of the ballot', () => {
    const s = run(S.choose, { type: 'choose', contestId: 'president', optionId: 'team-b' });
    assert.deepEqual(s.step === 'choose' && s.choices, { president: 'team-b' });
    assert.equal(run(s, { type: 'choose', contestId: 'senate', optionId: 'team-b' }), s);
    assert.equal(run(s, { type: 'choose', contestId: 'president', optionId: 'team-z' }), s);
    const errored = run(s, { type: 'encrypt_failed', message: 'boom' });
    assert.ok(errored.step === 'choose' && errored.error === 'boom');
    const cleared = run(errored, { type: 'choose', contestId: 'president', optionId: 'team-a' });
    assert.ok(cleared.step === 'choose' && cleared.error === null);
  });

  it('reviews only a complete choice encrypted for this ballot number', () => {
    assert.equal(run(S.choose, { type: 'encrypted', prepared: prepared() }), S.choose); // nothing chosen
    const chosen = run(S.choose, { type: 'choose', contestId: 'president', optionId: 'team-a' });
    assert.equal(run(chosen, { type: 'encrypted', prepared: prepared(2) }), chosen);
    const p = prepared();
    assert.deepEqual(run(chosen, { type: 'encrypted', prepared: p }), {
      step: 'review',
      ctx: S.choose.ctx,
      seq: 1,
      choices: { president: 'team-a' },
      prepared: p,
      signing: false,
      error: null,
      keyMissing: false,
    });
  });
});

describe('review: sign, audit, cast', () => {
  it('signs, and a failure keeps the ballot with the reason', () => {
    const signing = run(S.review, { type: 'sign_started' });
    assert.ok(signing.step === 'review' && signing.signing);
    const failed = run(signing, { type: 'sign_failed', message: 'cancelled', keyMissing: true });
    assert.ok(failed.step === 'review' && !failed.signing && failed.keyMissing);
    assert.equal(failed.step === 'review' && failed.error, 'cancelled');
    assert.equal(failed.step === 'review' && failed.prepared, S.review.prepared);
  });

  it('audits: the audited ballot is dropped, then encrypt again or change the choice', () => {
    const spoil = sendingSpoilLines(TIERS);
    const audited = run(S.review, { type: 'audit_done', audit: AUDIT, spoil });
    assert.deepEqual(audited, {
      step: 'audited',
      ctx: S.review.ctx,
      seq: 1,
      choices: { president: 'team-a' },
      audit: AUDIT,
      spoil,
    });
    assert.ok(!('prepared' in audited));
    const done: Record<TierRole, SpoilLine> = {
      ...spoil,
      county: { ...spoil.county, state: 'spoiled', boardSeq: 3, attempt: 1 },
    };
    const progressed = run(audited, { type: 'spoil_progress', spoil: done });
    assert.equal(progressed.step === 'audited' && progressed.spoil, done);
    const fresh = prepared(1, TC2);
    const again = run(progressed, { type: 'reencrypted', prepared: fresh });
    assert.ok(again.step === 'review' && again.prepared === fresh && again.seq === 1);
    assert.equal(run(progressed, { type: 'reencrypted', prepared: prepared(2) }), progressed);
    assert.deepEqual(run(progressed, { type: 'change_choice' }), {
      step: 'choose',
      ctx: S.review.ctx,
      seq: 1,
      choices: { president: 'team-a' },
      error: null,
    });
  });

  it('casting keeps only the summary: no choices map, no secrets, no randomness', () => {
    const l = waitingLines(TIERS);
    const casting = run(S.review, { type: 'cast_started', lines: l });
    assert.deepEqual(casting, {
      step: 'casting',
      ctx: S.review.ctx,
      cast: {
        electionId: 'e1',
        countyId: 'pine',
        alias: ALIAS,
        seq: 1,
        tc: TC,
        trackingCode: prepared().trackingCode,
        choiceLabel: 'Team A',
      },
      lines: l,
    });
    const json = JSON.stringify(casting);
    assert.ok(!json.includes('secrets'));
    assert.ok(!json.includes(SECRET_R));
    assert.ok(!json.includes('"choices"'));
    assert.ok(!json.includes('"prepared"'));
    assert.ok(!json.includes('"ballot"'));
    const finishedState = run(casting, {
      type: 'cast_finished',
      lines: lines(),
      reports: [],
      receipt: null,
    });
    const json2 = JSON.stringify(finishedState);
    assert.ok(!json2.includes('secrets') && !json2.includes(SECRET_R));
  });

  it('updates the lines while casting, then finishes', () => {
    const progress = lines({ county: { state: 'retrying', nextRetryAt: 5 } });
    const s = run(S.casting, { type: 'cast_progress', lines: progress });
    assert.equal(s.step === 'casting' && s.lines, progress);
    const reports: MismatchReport[] = [];
    const receipt = { format: 'vs-receipt/v1' } as unknown as Receipt;
    const end = run(s, { type: 'cast_finished', lines: lines(), reports, receipt });
    assert.deepEqual(end, {
      step: 'finished',
      ctx: S.casting.ctx,
      cast: S.casting.cast,
      lines: lines(),
      reports,
      receipt,
    });
  });
});

describe('re-voting after a cast', () => {
  it('only when all three confirmed and the county lists the ballot', () => {
    const next = ctx({ nextSeq: 2, lastBallot: { seq: 1, tc: TC } });
    const ok = finished();
    assert.equal(canRevote(ok), true);
    assert.deepEqual(run(ok, { type: 'start_revote', ctx: next }), {
      step: 'choose',
      ctx: next,
      seq: 2,
      choices: {},
      error: null,
    });
    // The county has not stored it yet (nextSeq still 1).
    assert.equal(run(ok, { type: 'start_revote', ctx: ctx({ nextSeq: 1 }) }), ok);
    // Not all confirmed.
    const bad = finished(lines({ federal: { state: 'mismatch' } }));
    assert.equal(canRevote(bad), false);
    assert.equal(run(bad, { type: 'start_revote', ctx: next }), bad);
    // Over the limit.
    const limited = finished(lines(), ctx({ seqLimit: 1 }));
    assert.equal(canRevote(limited), false);
    assert.equal(
      run(limited, { type: 'start_revote', ctx: ctx({ nextSeq: 2, seqLimit: 1 }) }),
      limited,
    );
    for (const s of Object.values(S)) assert.equal(canRevote(s as BallotFlowState), false);
  });
});

describe('unchanged pairs return the same object', () => {
  const c = ctx();
  const samples: [BallotFlowState, BallotFlowAction][] = [
    [S.loading, { type: 'retry_load' }],
    [S.loading, { type: 'key_started' }],
    [S.loading, { type: 'choose', contestId: 'president', optionId: 'team-a' }],
    [S.blocked, { type: 'loaded', ctx: c }],
    [S.blocked, { type: 'change_choice' }],
    [S.key, { type: 'loaded', ctx: c }],
    [S.key, { type: 'key_ready', ctx: c }],
    [S.key, { type: 'cast_started', lines: lines() }],
    [S.keyWait, { type: 'key_started' }],
    [S.keyWait, { type: 'replace_key' }],
    [S.previous, { type: 'choose', contestId: 'president', optionId: 'team-a' }],
    [S.previous, { type: 'loaded', ctx: c }],
    [S.choose, { type: 'sign_started' }],
    [S.choose, { type: 'cast_started', lines: lines() }],
    [S.choose, { type: 'replace_key' }],
    [S.review, { type: 'choose', contestId: 'president', optionId: 'team-b' }],
    [S.review, { type: 'encrypted', prepared: prepared() }],
    [S.review, { type: 'change_choice' }],
    [S.review, { type: 'start_revote', ctx: c }],
    [S.audited, { type: 'cast_started', lines: lines() }],
    [S.audited, { type: 'sign_started' }],
    [S.audited, { type: 'encrypted', prepared: prepared() }],
    [S.casting, { type: 'start_revote', ctx: c }],
    [S.casting, { type: 'audit_done', audit: AUDIT, spoil: sendingSpoilLines(TIERS) }],
    [S.casting, { type: 'cast_started', lines: lines() }],
    [finished(), { type: 'cast_progress', lines: lines() }],
    [finished(), { type: 'loaded', ctx: c }],
  ];
  for (const [s, a] of samples) {
    it(`${s.step} ignores ${a.type}`, () => {
      assert.equal(ballotFlowReducer(s, a), s);
    });
  }
});

describe('confirmation lines', () => {
  const L = 'County Vote (Dallas County)';
  it('names the tier, the choice and the state', () => {
    const now = 1_000_000;
    const cases: [Partial<TierLine>, string][] = [
      [{ state: 'confirmed', boardSeq: 1042 }, `${L} - Team A - Confirmed ✓ board #1042`],
      [
        { state: 'retrying', attempt: 3, nextRetryAt: now + 3_200 },
        `${L} - Team A - Retrying… ⟳ (attempt 3, next try in 4 s)`,
      ],
      [
        { state: 'retrying', attempt: 2, nextRetryAt: null },
        `${L} - Team A - Retrying… ⟳ (attempt 2)`,
      ],
      [{ state: 'mismatch' }, `${L} - Team A - Mismatch ✗`],
      [
        { state: 'refused', problem: { code: 'spoiled', message: 'x' } },
        `${L} - Team A - Refused (spoiled)`,
      ],
      [{ state: 'gave_up', attempt: 8 }, `${L} - Team A - No answer ✗ (gave up after 8 tries)`],
      [{ state: 'waiting', attempt: 0 }, `${L} - Team A - Waiting…`],
      [{ state: 'sending', attempt: 1 }, `${L} - Team A - Sending…`],
      [{ state: 'sending', attempt: 4 }, `${L} - Team A - Sending… (attempt 4)`],
    ];
    for (const [over, text] of cases) {
      assert.equal(confirmationLineText(line('county', over), L, 'Team A', now), text);
    }
    assert.equal(
      lineStatusText(line('county', { state: 'retrying', attempt: 1, nextRetryAt: 0 }), 5000),
      'Retrying… ⟳ (attempt 1, next try in 0 s)',
    );
  });

  it('says "confirmed across all 3" only when finished and all three confirmed', () => {
    assert.equal(ALL_CONFIRMED_TEXT, 'Your vote has been confirmed across all 3 databases.');
    assert.equal(allConfirmedText(finished()), ALL_CONFIRMED_TEXT);
    assert.equal(allConfirmed(lines()), true);
    for (const state of ['mismatch', 'refused', 'gave_up', 'retrying', 'sending'] as const) {
      assert.equal(allConfirmedText(finished(lines({ state: { state } }))), null, state);
    }
    // Still casting, even with three confirmed lines: not yet.
    assert.equal(allConfirmedText({ ...S.casting, lines: lines() }), null);
    for (const s of Object.values(S)) assert.equal(allConfirmedText(s as BallotFlowState), null);
  });

  it('describes spoil lines and mismatch reports', () => {
    const base = sendingSpoilLines(TIERS).county;
    assert.equal(spoilLineText(base), 'Sending…');
    assert.equal(spoilLineText({ ...base, state: 'spoiled', boardSeq: 12 }), 'Spoiled ✓ board #12');
    assert.equal(
      spoilLineText({ ...base, state: 'retrying', attempt: 2 }),
      'Retrying… ⟳ (attempt 2)',
    );
    assert.equal(
      spoilLineText({ ...base, state: 'refused', problem: { code: 'already_cast', message: 'x' } }),
      'Refused (already_cast)',
    );
    const labels = { county: 'C', state: 'S', federal: 'F' };
    assert.equal(
      reportText({ accused: 'federal', to: 'state', outcome: 'recorded', code: null }, labels),
      'Reported to S: recorded as an alert on its public board',
    );
    assert.equal(
      reportText(
        { accused: 'federal', to: 'county', outcome: 'refused', code: 'not_verifiable' },
        labels,
      ),
      'Reported to C: refused (not_verifiable)',
    );
    assert.match(
      reportText({ accused: 'federal', to: 'county', outcome: 'no_evidence', code: null }, labels),
      /^Not reported to C: /,
    );
  });
});

describe('headings', () => {
  it('has a heading for every step', () => {
    for (const s of [...Object.values(S), finished()]) {
      assert.ok(stepHeading(s as BallotFlowState).length > 0);
    }
    assert.equal(stepHeading(S.review), 'Your tracking code');
    assert.equal(stepHeading(finished()), 'Your vote is confirmed');
    assert.equal(
      stepHeading(finished(lines({ state: { state: 'mismatch' } }))),
      'Your ballot was sent',
    );
    assert.equal(stepHeading({ ...S.choose, seq: 2 }), 'Change your vote');
  });
});

describe('securityChecklist', () => {
  const names = { county: 'Pine County', state: 'State of Aurora' };
  const statuses = (s: BallotFlowState): Record<string, SecurityCheckStatus> =>
    Object.fromEntries(securityChecklist(s, names).map((c) => [c.id, c.status]));

  it('lists the checks in order with their names', () => {
    const list = securityChecklist(S.loading, names);
    assert.deepEqual(
      list.map((c) => c.id),
      [...SECURITY_CHECK_IDS],
    );
    assert.deepEqual(SECURITY_CHECK_IDS, [
      'session',
      'manifest',
      'joint_key',
      'same_manifest',
      'alias',
      'ballot_numbers',
      'voting_key',
      'roster',
      'encrypt',
      'proofs',
      'tracking_code',
      'signature',
      'county',
      'state',
      'federal',
    ]);
    const label = new Map(list.map((c) => [c.id, c.label]));
    assert.equal(label.get('alias'), 'Anonymous alias for this election from Pine County');
    assert.equal(
      label.get('roster'),
      'Voting passkey stored at Pine County, State of Aurora and Federal',
    );
    assert.equal(
      label.get('state'),
      'State of Aurora signature checked against its pinned key; tracking code matches',
    );
    assert.equal(
      label.get('federal'),
      'Federal signature checked against its pinned key; tracking code matches',
    );
    assert.equal(label.get('tracking_code'), 'Tracking code shown before you choose Cast or Audit');
  });

  it('moves along the steps', () => {
    assert.deepEqual(statuses(S.loading), {
      session: 'done',
      manifest: 'running',
      joint_key: 'running',
      same_manifest: 'running',
      alias: 'running',
      ballot_numbers: 'todo',
      voting_key: 'todo',
      roster: 'todo',
      encrypt: 'todo',
      proofs: 'todo',
      tracking_code: 'todo',
      signature: 'todo',
      county: 'todo',
      state: 'todo',
      federal: 'todo',
    });
    assert.equal(statuses({ ...S.blocked, reason: 'signed_out' }).session, 'failed');
    assert.equal(statuses({ ...S.blocked, reason: 'manifest_refused' }).manifest, 'failed');
    assert.equal(statuses(S.blocked).alias, 'failed');
    const key = statuses(S.key);
    assert.equal(key.alias, 'done');
    assert.equal(key.voting_key, 'todo');
    assert.equal(statuses({ ...S.key, busy: true }).voting_key, 'running');
    assert.equal(statuses({ ...S.key, error: 'x' }).voting_key, 'failed');
    assert.deepEqual(
      [statuses(S.keyWait).voting_key, statuses(S.keyWait).roster],
      ['done', 'running'],
    );
    assert.deepEqual([statuses(S.choose).roster, statuses(S.choose).encrypt], ['done', 'todo']);
    const review = statuses(S.review);
    assert.deepEqual(
      [review.encrypt, review.proofs, review.tracking_code, review.signature],
      ['done', 'done', 'done', 'todo'],
    );
    assert.equal(statuses({ ...S.review, signing: true }).signature, 'running');
    assert.equal(statuses({ ...S.review, error: 'x' }).signature, 'failed');
    const casting = statuses({
      ...S.casting,
      lines: lines({ county: { state: 'retrying' }, state: { state: 'mismatch' } }),
    });
    assert.deepEqual(
      [casting.signature, casting.county, casting.state, casting.federal],
      ['done', 'running', 'failed', 'done'],
    );
    const prev = statuses({ ...S.previous, check: checkLines() });
    assert.deepEqual([prev.county, prev.state, prev.federal], ['done', 'done', 'done']);
    assert.equal(statuses({ ...S.previous, checking: true }).county, 'running');
    assert.equal(statuses({ ...S.previous, check: checkLines('invalid') }).federal, 'failed');
    const done = statuses(finished());
    assert.ok(Object.values(done).every((v) => v === 'done'));
  });
});

describe('context helpers', () => {
  it('merges a fresh GET /me/ballot for the same alias only', () => {
    const c = ctx({ votingKeys: [] });
    const my = {
      electionId: 'e1',
      countyId: 'pine',
      alias: ALIAS,
      nextSeq: 2,
      lastBallot: { seq: 1, tc: TC },
      votingKeys: [{ credentialId: 'key-3', boardSeq: 11, ready: true }],
      votingKeysLeft: 8,
      seqLimit: 20,
    } as unknown as MyBallotResponse;
    const merged = withMyBallot(c, my);
    assert.equal(merged.nextSeq, 2);
    assert.deepEqual(merged.lastBallot, { seq: 1, tc: TC });
    assert.deepEqual(merged.votingKeys, [{ credentialId: 'key-3', boardSeq: 11, ready: true }]);
    assert.equal(merged.votingKeysLeft, 8);
    assert.equal(merged.seqLimit, 20);
    assert.equal(merged.manifestHash, c.manifestHash);
    assert.equal(readyKeyId(merged), 'key-3');
    assert.equal(withMyBallot(c, { ...my, alias: 'x'.repeat(22) } as MyBallotResponse), c);
    assert.equal(withMyBallot(c, { ...my, electionId: 'e2' } as MyBallotResponse), c);
  });

  it('marks a just-created key active (and ready when the county said so)', () => {
    const c = ctx({ votingKeys: [] });
    assert.deepEqual(
      withCreatedKey(c, { credentialId: 'k', boardSeq: 4, ready: true }).votingKeys,
      [{ credentialId: 'k', boardSeq: 4, ready: true }],
    );
    assert.equal(
      readyKeyId(withCreatedKey(c, { credentialId: 'k', boardSeq: null, ready: false })),
      null,
    );
    const listed = ctx({ votingKeys: [{ credentialId: 'k', boardSeq: 9, ready: true }] });
    assert.deepEqual(
      withCreatedKey(listed, { credentialId: 'k', boardSeq: null, ready: false }).votingKeys,
      [{ credentialId: 'k', boardSeq: 9, ready: true }],
    );
  });

  it('starts every cast line waiting and every spoil line sending', () => {
    const w = waitingLines(TIERS);
    assert.deepEqual(
      Object.values(w).map((l) => [l.tierId, l.state, l.attempt]),
      [
        ['pine', 'waiting', 0],
        ['aurora', 'waiting', 0],
        ['federal', 'waiting', 0],
      ],
    );
    const s = sendingSpoilLines(TIERS);
    assert.ok(Object.values(s).every((l) => l.state === 'sending'));
  });
});

describe('loadFailure', () => {
  const http = (status: number, code: string) => new TierCallError('pine', 'http', status, code);
  it('maps each tier answer to a blocked reason', () => {
    assert.deepEqual(loadFailure(http(401, 'unauthenticated')), {
      reason: 'signed_out',
      detail: null,
      retryable: false,
    });
    assert.equal(loadFailure(http(403, 'not_registered')).reason, 'not_registered');
    assert.deepEqual(loadFailure(http(503, 'election_not_open_yet')), {
      reason: 'not_open_yet',
      detail: null,
      retryable: true,
    });
    assert.equal(loadFailure(http(409, 'election_closed')).reason, 'closed');
    assert.equal(loadFailure(http(409, 'outside_window')).reason, 'outside_window');
    // An older server has no GET /me/ballot.
    assert.equal(loadFailure(http(404, 'not_found')).reason, 'unsupported_server');
    const net = loadFailure(new TierCallError('pine', 'network', null, 'network_error'));
    assert.deepEqual([net.reason, net.retryable], ['load_failed', true]);
    assert.equal(loadFailure(http(400, 'bad_request')).retryable, false);
    assert.equal(loadFailure(new TierNotDeployedError('pine')).retryable, false);
  });

  it('maps manifest refusals, telling closed from not yet open', () => {
    const closed = loadFailure(
      new ManifestRefusedError('not_open', "federal's records say CLOSED, not OPEN"),
    );
    assert.deepEqual([closed.reason, closed.retryable], ['closed', false]);
    const early = loadFailure(
      new ManifestRefusedError('not_open', "federal's records say KEY_CEREMONY, not OPEN"),
    );
    assert.deepEqual([early.reason, early.retryable], ['not_open_yet', true]);
    for (const reason of [
      'county_manifest_refused',
      'federal_manifest_refused',
      'manifest_differs',
    ] as const) {
      const f = loadFailure(new ManifestRefusedError(reason, 'x'));
      assert.deepEqual([f.reason, f.retryable], ['manifest_refused', false]);
      assert.ok(f.detail !== null && f.detail.length > 0);
    }
  });
});
