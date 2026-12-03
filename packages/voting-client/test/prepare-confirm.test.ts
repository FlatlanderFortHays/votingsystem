// prepareBallot, the audit, the cast request and verifyConfirmation.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  b64uToBytes,
  BallotError,
  bytesToB64u,
  computeCastChallenge,
  computeTrackingCode,
} from '@vs/crypto';
import {
  auditPrepared,
  buildCastRequest,
  castChallengeFor,
  choiceLabelFor,
  loadBallotContext,
  prepareBallot,
  verifyConfirmation,
  type BallotContext,
} from '../src/index.js';
import {
  ALIAS,
  CFG,
  COUNTY,
  ELECTION,
  fakeSign,
  makeWorld,
  PINE_CHOICES,
  seededRng,
  signConfirmationAs,
  TOKEN,
} from './fixtures.js';

let ctx: BallotContext;
before(async () => {
  ctx = await loadBallotContext(makeWorld().env, {
    countyId: COUNTY,
    electionId: ELECTION,
    token: TOKEN,
  });
});

describe('prepareBallot', () => {
  test('encrypts the choices; the tracking code has 13 groups of 4', () => {
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    assert.equal(p.alias, ALIAS);
    assert.equal(p.seq, 1);
    assert.equal(p.tc, bytesToB64u(computeTrackingCode(p.ballot)));
    assert.match(p.trackingCode, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){12}$/);
    assert.equal(p.trackingCode.split('-').length, 13);
    assert.deepEqual({ ...p.choices }, PINE_CHOICES);
    assert.equal(p.ballot.countyId, COUNTY);
    assert.equal(p.secrets.contests.length, 3);
  });

  test('a seeded rng reproduces the ballot; the default rng does not', () => {
    const a = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES, rng: seededRng('s') });
    const b = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES, rng: seededRng('s') });
    const c = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    assert.equal(a.tc, b.tc);
    assert.deepEqual(a.ballot, b.ballot);
    assert.notEqual(a.tc, c.tc);
  });

  test('unknown or missing choices throw BallotError', () => {
    assert.throws(
      () => prepareBallot(ctx, { seq: 1, choices: { ...PINE_CHOICES, president: 'nobody' } }),
      BallotError,
    );
    const missing: Record<string, string> = { ...PINE_CHOICES };
    delete missing['sheriff-pine'];
    assert.throws(() => prepareBallot(ctx, { seq: 1, choices: missing }), BallotError);
    assert.throws(
      () => prepareBallot(ctx, { seq: 1, choices: { ...PINE_CHOICES, 'sheriff-cedar': 'grove' } }),
      BallotError,
    );
  });

  test('the choice label: one contest names the option; several name title and option', () => {
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    assert.equal(
      p.choiceLabel,
      'President: Alex Rivers; Governor of Aurora: Dana Frost; Sheriff of Pine County: Indy Spruce',
    );
    const one = { ...ctx, contests: ctx.contests.slice(2) };
    assert.equal(choiceLabelFor(one, { 'sheriff-pine': 'bark' }), 'Jules Bark');
  });
});

describe('the audit', () => {
  test('an honest ballot audits ok and shows the choices', () => {
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    const audit = auditPrepared(ctx, p);
    assert.equal(audit.ok, true);
    assert.equal(audit.reason, null);
    assert.equal(audit.trackingCode, p.trackingCode);
    assert.deepEqual(
      audit.contests.map((c) => c.chosenLabel),
      ['Alex Rivers', 'Dana Frost', 'Indy Spruce'],
    );
    const sheriff = audit.contests[2]!;
    assert.deepEqual(
      sheriff.options.map((o) => o.m),
      sheriff.options.map((o) => (o.optionId === 'spruce' ? 1 : 0)),
    );
  });

  test('a tampered ciphertext fails', () => {
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    const other = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    const ballot = structuredClone(p.ballot);
    ballot.contests[0]!.selections[0]!.alpha = other.ballot.contests[0]!.selections[0]!.alpha;
    const audit = auditPrepared(ctx, { ...p, ballot });
    assert.equal(audit.ok, false);
    assert.equal(audit.reason, 'ciphertext_mismatch');
  });

  test('a ballot that encrypts other choices than shown fails', () => {
    const p = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    const audit = auditPrepared(ctx, { ...p, choices: { ...PINE_CHOICES, president: 'summit' } });
    assert.equal(audit.ok, false);
    assert.equal(audit.reason, 'choice_differs');
    const q = prepareBallot(ctx, { seq: 1, choices: PINE_CHOICES });
    assert.equal(auditPrepared(ctx, { ...p, tc: q.tc }).reason, 'tc_differs');
  });
});

describe('the cast request', () => {
  test('castChallengeFor and buildCastRequest', async () => {
    const p = prepareBallot(ctx, { seq: 2, choices: PINE_CHOICES });
    assert.deepEqual(
      castChallengeFor(p),
      computeCastChallenge({ electionId: ELECTION, alias: ALIAS, seq: 2, tc: b64uToBytes(p.tc) }),
    );
    const a = await fakeSign('c'.repeat(30))();
    const req = buildCastRequest(p, a);
    assert.deepEqual(Object.keys(req), [
      'electionId',
      'countyId',
      'alias',
      'seq',
      'ballot',
      'tc',
      'webauthn',
    ]);
    assert.equal(req.tc, p.tc);
    assert.equal(req.webauthn.credentialId, 'c'.repeat(30));
    assert.ok(!JSON.stringify(req).includes('"r"'), 'no randomness in the request');
    assert.throws(() => buildCastRequest(p, { ...a, authenticatorData: 'x' }), BallotError);
  });
});

describe('verifyConfirmation', () => {
  const TC = 'A'.repeat(43);
  const TC2 = `${'B'.repeat(42)}E`;
  const conf = (tier: string, over: Record<string, unknown> = {}) => ({
    tier,
    electionId: ELECTION,
    countyId: COUNTY,
    alias: ALIAS,
    seq: 1,
    tc: TC,
    boardSeq: 9,
    receivedAt: '2026-12-02T10:00:00.000Z',
    ...over,
  });
  const expected = (tierId: string) => ({
    tierId,
    electionId: ELECTION,
    countyId: COUNTY,
    alias: ALIAS,
    seq: 1,
    tc: TC,
  });

  test('ok', () => {
    const signed = signConfirmationAs(conf('aurora'));
    const r = verifyConfirmation(CFG, expected('aurora'), signed);
    assert.equal(r.ok, true);
    assert.deepEqual(r.ok ? r.signed : null, signed);
  });

  test('each failure, in order', () => {
    const reason = (answer: unknown, tierId = 'aurora') => {
      const r = verifyConfirmation(CFG, expected(tierId), answer);
      return r.ok ? 'ok' : r.reason;
    };
    assert.equal(reason({ nope: 1 }), 'malformed');
    assert.equal(reason(null), 'malformed');
    // malformed beats everything else
    assert.equal(reason({ ...signConfirmationAs(conf('aurora')), extra: 1 }), 'malformed');
    // signature before tier, tc and fields
    assert.equal(
      reason({ ...signConfirmationAs(conf('aurora')), signature: 'A'.repeat(86) }),
      'bad_signature',
    );
    const tampered = signConfirmationAs(conf('aurora'));
    assert.equal(
      reason({ ...tampered, confirmation: { ...tampered.confirmation, tc: TC2 } }),
      'bad_signature',
    );
    assert.equal(reason(signConfirmationAs(conf('aurora', { tc: TC2 }))), 'tc_mismatch');
    for (const over of [{ electionId: 'e2' }, { countyId: 'cedar' }, { seq: 2 }]) {
      assert.equal(reason(signConfirmationAs(conf('aurora', over))), 'field_mismatch');
    }
    assert.equal(
      reason(signConfirmationAs(conf('aurora', { alias: 'AQECAwQFBgcICQoLDA0ODw' }))),
      'field_mismatch',
    );
  });

  test('the PINNED key of the tier that was asked, whatever tier the answer names', () => {
    // federal's valid confirmation returned by the state: signed by federal, not by aurora
    const fromFederal = signConfirmationAs(conf('federal'));
    assert.deepEqual(verifyConfirmation(CFG, expected('aurora'), fromFederal), {
      ok: false,
      reason: 'bad_signature',
    });
    // signed with aurora's key but naming federal
    const misnamed = signConfirmationAs(conf('federal'), 'aurora');
    assert.deepEqual(verifyConfirmation(CFG, expected('aurora'), misnamed), {
      ok: false,
      reason: 'wrong_tier',
    });
    // a config without a pinned key cannot verify anything
    const cfg = structuredClone(CFG);
    cfg.states[0]!.publicKey = null;
    assert.deepEqual(
      verifyConfirmation(cfg, expected('aurora'), signConfirmationAs(conf('aurora'))),
      {
        ok: false,
        reason: 'bad_signature',
      },
    );
  });
});
