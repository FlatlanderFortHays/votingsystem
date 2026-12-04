// Phase 4b voting wire shapes (DESIGN 10, 14, 15).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { z } from 'zod';
import {
  BALLOT_CHECK_FORMAT,
  BallotCheckParamsSchema,
  BallotCheckSchema,
  MAX_VOTING_KEYS_PER_ALIAS,
  MismatchClaimSchema,
  MismatchReportRequestSchema,
  MismatchReportResponseSchema,
  MY_BALLOT_FORMAT,
  MyBallotQuerySchema,
  MyBallotResponseSchema,
  NextSeqSchema,
  RECEIPT_FORMAT,
  ReceiptSchema,
  ROSTER_FORMAT,
  RosterPageSchema,
  RosterPushRequestSchema,
  RosterPushResponseSchema,
  RosterQuerySchema,
  SpoiledRequestSchema,
  SpoiledResponseSchema,
  TierRoleSchema,
  TrackingCodeDisplaySchema,
  VOTING_KEY_TITLE_MAX,
  VOTING_KEY_USER_NAME_PREFIX,
  votingKeyUserName,
  type ElectionManifest,
  VotingKeyOptionsRequestSchema,
  VotingKeyOptionsResponseSchema,
  VotingKeyVerifyRequestSchema,
  VotingKeyVerifyResponseSchema,
} from '../src/index.js';

const K = 'A'.repeat(43); // canonical 32 bytes
const K2 = `${'B'.repeat(42)}E`;
const SIG = 'A'.repeat(86);
const ALIAS = 'AAECAwQFBgcICQoLDA0ODw';
const ALIAS2 = 'AQECAwQFBgcICQoLDA0ODw';
const CRED = 'Y3JlZGVudGlhbC1pZC0wMDE';
const UUID = '0b6f8c1e-7d1a-4c3b-9a55-2f8e4d6c1b70';
const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';
const TRACKING = Array.from({ length: 13 }, () => '7KQ2').join('-');

const ok = (schema: z.ZodType, value: unknown): void => {
  const r = schema.safeParse(value);
  assert.equal(r.success, true, r.success ? '' : JSON.stringify(r.error.issues));
};
const bad = (schema: z.ZodType, value: unknown, why?: string): void => {
  assert.equal(schema.safeParse(value).success, false, why ?? JSON.stringify(value));
};

const manifest = {
  version: 1,
  electionId: 'e1',
  title: 'Demo',
  opensAt: T0,
  closesAt: T1,
  contests: [
    {
      contestId: 'sheriff-pine',
      jurisdiction: 'pine',
      title: 'Sheriff',
      selections: 1,
      options: [
        { optionId: 'spruce', label: 'Indy Spruce' },
        { optionId: 'skip', label: 'Skip this contest' },
      ],
    },
  ],
  ballotStyles: [{ styleId: 'pine', countyId: 'pine', contestIds: ['sheriff-pine'] }],
  trustees: [{ trusteeId: 'pine', publicKey: K2, pok: { a: K, z: K } }],
  jointKey: K2,
  tierPublicKeys: [{ tierId: 'federal', publicKey: K }],
};

const confirmation = (tier: string, over: Record<string, unknown> = {}) => ({
  confirmation: {
    tier,
    electionId: 'e1',
    countyId: 'pine',
    alias: ALIAS,
    seq: 1,
    tc: K,
    boardSeq: 7,
    receivedAt: T0,
    ...over,
  },
  signature: SIG,
});

describe('constants', () => {
  test('formats, limits and the tracking-code display', () => {
    assert.equal(MY_BALLOT_FORMAT, 'vs-my-ballot/v1');
    assert.equal(ROSTER_FORMAT, 'vs-roster/v1');
    assert.equal(BALLOT_CHECK_FORMAT, 'vs-ballot-check/v1');
    assert.equal(RECEIPT_FORMAT, 'vs-receipt/v1');
    assert.equal(MAX_VOTING_KEYS_PER_ALIAS, 10);
    assert.equal(VOTING_KEY_USER_NAME_PREFIX, 'Vote key · ');
    assert.equal(VOTING_KEY_TITLE_MAX, 48);
    assert.deepEqual(TierRoleSchema.options, ['county', 'state', 'federal']);
    ok(NextSeqSchema, 1);
    ok(NextSeqSchema, 1_000_001);
    bad(NextSeqSchema, 0);
    bad(NextSeqSchema, 1_000_002);
    ok(TrackingCodeDisplaySchema, TRACKING);
    bad(TrackingCodeDisplaySchema, TRACKING.toLowerCase());
    bad(TrackingCodeDisplaySchema, TRACKING.replace(/-/g, ''));
    bad(TrackingCodeDisplaySchema, TRACKING.slice(5)); // 12 groups
    bad(TrackingCodeDisplaySchema, `${TRACKING}-7KQ2`); // 14 groups
    bad(TrackingCodeDisplaySchema, TRACKING.replace('7KQ2', 'OKQ2')); // O is not Crockford
    bad(TrackingCodeDisplaySchema, TRACKING.replace('7KQ2', 'UKQ2'));
  });
});

describe('votingKeyUserName (review F3)', () => {
  const base = { electionId: 'e', title: 'Demo' } as const;
  test('version 2: only the year, never the free election name', () => {
    const m = { ...base, version: 2, year: 2027, title: 'URGENT call 555-0100' };
    assert.equal(votingKeyUserName(m as unknown as ElectionManifest), 'Vote key · 2027 election');
  });
  test('version 1: the template title, cut by code points (no lone surrogate)', () => {
    const title = `a${'\u{1F600}'.repeat(60)}`;
    const name = votingKeyUserName({ ...base, version: 1, title } as unknown as ElectionManifest);
    assert.equal([...name].length, [...VOTING_KEY_USER_NAME_PREFIX].length + VOTING_KEY_TITLE_MAX);
    assert.equal(name.isWellFormed(), true);
    assert.equal(
      votingKeyUserName({ ...base, version: 1 } as unknown as ElectionManifest),
      'Vote key · Demo',
    );
  });
});

describe('GET /me/ballot', () => {
  const answer = {
    format: MY_BALLOT_FORMAT,
    electionId: 'e1',
    countyId: 'pine',
    alias: ALIAS,
    nextSeq: 2,
    lastBallot: { seq: 1, tc: K },
    votingKeys: [{ credentialId: CRED, boardSeq: 12, ready: true }],
    votingKeysLeft: 9,
    seqLimit: 20,
    signedManifest: { manifest, signature: SIG },
  };
  test('valid answers', () => {
    ok(MyBallotQuerySchema, { election: 'e1' });
    bad(MyBallotQuerySchema, {});
    bad(MyBallotQuerySchema, { election: 'e1', county: 'pine' });
    ok(MyBallotResponseSchema, answer);
    ok(MyBallotResponseSchema, {
      ...answer,
      nextSeq: 1,
      lastBallot: null,
      votingKeys: [],
      votingKeysLeft: 10,
      seqLimit: null,
    });
  });
  test('refusals', () => {
    bad(MyBallotResponseSchema, { ...answer, extra: 1 });
    bad(MyBallotResponseSchema, {
      ...answer,
      votingKeys: [answer.votingKeys[0], answer.votingKeys[0]],
    });
    bad(MyBallotResponseSchema, { ...answer, votingKeysLeft: 11 });
    bad(MyBallotResponseSchema, { ...answer, alias: 'short' });
    bad(MyBallotResponseSchema, { ...answer, nextSeq: 0 });
    bad(MyBallotResponseSchema, { ...answer, format: 'vs-my-ballot/v2' });
    bad(MyBallotResponseSchema, {
      ...answer,
      votingKeys: [{ ...answer.votingKeys[0], publicKey: K }],
    });
    // never a voter id or name
    bad(MyBallotResponseSchema, { ...answer, principalId: UUID });
  });
});

describe('the voting passkey', () => {
  const options = {
    challenge: K,
    rp: { name: 'VotingSystem', id: 'localhost' },
    user: { id: 'dXNlcg', name: 'Vote key · Demo', displayName: 'Vote key · Demo' },
    pubKeyCredParams: [{ type: 'public-key', alg: -8 }],
  };
  const registration = {
    id: CRED,
    rawId: CRED,
    type: 'public-key',
    response: { clientDataJSON: 'eyJ9', attestationObject: 'o2Nm' },
    clientExtensionResults: {},
  };
  test('options and verify', () => {
    ok(VotingKeyOptionsRequestSchema, { electionId: 'e1' });
    bad(VotingKeyOptionsRequestSchema, { electionId: 'e1', alias: ALIAS });
    ok(VotingKeyOptionsResponseSchema, { challengeId: UUID, options });
    bad(VotingKeyOptionsResponseSchema, { challengeId: 'x', options });
    ok(VotingKeyVerifyRequestSchema, { challengeId: UUID, response: registration });
    bad(VotingKeyVerifyRequestSchema, { challengeId: UUID });
    const done = {
      electionId: 'e1',
      countyId: 'pine',
      credentialId: CRED,
      boardSeq: 4,
      ready: true,
    };
    ok(VotingKeyVerifyResponseSchema, done);
    bad(VotingKeyVerifyResponseSchema, { ...done, ready: false });
    bad(VotingKeyVerifyResponseSchema, { ...done, alias: ALIAS });
  });
});

describe('the roster', () => {
  const entry = {
    seq: 4,
    prevHash: K,
    entryType: 'roster_entry',
    body: {
      electionId: 'e1',
      countyId: 'pine',
      alias: ALIAS,
      credentials: [{ credentialId: CRED, publicKey: 'pQECAyYgASFY', algorithm: -7 }],
    },
    entryHash: K2,
    sig: SIG,
    createdAt: T0,
  };
  test('POST /roster', () => {
    ok(RosterPushRequestSchema, { entry });
    bad(RosterPushRequestSchema, { entry: { ...entry, entryType: 'ballot_cast' } });
    bad(RosterPushRequestSchema, { entry, extra: 1 });
    const answer = {
      tier: 'aurora',
      electionId: 'e1',
      countyId: 'pine',
      alias: ALIAS,
      countyBoardSeq: 4,
      applied: true,
      boardSeq: 30,
    };
    ok(RosterPushResponseSchema, answer);
    ok(RosterPushResponseSchema, { ...answer, applied: false, boardSeq: null });
    bad(RosterPushResponseSchema, { ...answer, boardSeq: 0 });
  });
  test('GET /roster query', () => {
    const q = RosterQuerySchema.parse({ election: 'e1', county: 'pine' });
    assert.equal(q.limit, 500);
    assert.equal(RosterQuerySchema.parse({ election: 'e1', county: 'pine', limit: '7' }).limit, 7);
    ok(RosterQuerySchema, { election: 'e1', county: 'pine', after: ALIAS, limit: '1000' });
    bad(RosterQuerySchema, { election: 'e1', county: 'pine', limit: '1001' });
    bad(RosterQuerySchema, { election: 'e1', county: 'pine', limit: '0' });
    bad(RosterQuerySchema, { election: 'e1', county: 'pine', after: 'x' });
    bad(RosterQuerySchema, { election: 'e1' });
  });
  test('GET /roster page: aliases and keys, no names', () => {
    const key = {
      credentialId: CRED,
      publicKey: 'pQECAyYgASFY',
      algorithm: -7,
      status: 'active',
      countyBoardSeq: 4,
    };
    const page = {
      format: ROSTER_FORMAT,
      tier: 'pine',
      electionId: 'e1',
      countyId: 'pine',
      asOf: T0,
      aliases: [
        { alias: ALIAS, keys: [{ ...key, status: 'revoked', countyBoardSeq: 2 }, key] },
        { alias: ALIAS2, keys: [key] },
      ],
      next: null,
    };
    ok(RosterPageSchema, page);
    ok(RosterPageSchema, { ...page, aliases: [], next: ALIAS2 });
    bad(RosterPageSchema, { ...page, aliases: [{ alias: ALIAS, keys: [] }] });
    bad(RosterPageSchema, {
      ...page,
      aliases: [{ alias: ALIAS, keys: Array(MAX_VOTING_KEYS_PER_ALIAS + 1).fill(key) }],
    });
    bad(RosterPageSchema, {
      ...page,
      aliases: [{ alias: ALIAS, keys: [{ ...key, status: 'x' }] }],
    });
    bad(RosterPageSchema, { ...page, aliases: [{ alias: ALIAS, keys: [key], name: 'A' }] });
    bad(RosterPageSchema, {
      ...page,
      aliases: [{ alias: ALIAS, keys: [{ ...key, voterId: UUID }] }],
    });
  });
});

describe('spoiled ballots', () => {
  test('request and answer', () => {
    const proof01 = { a0: K, b0: K, a1: K, b1: K, c0: K, c1: K, z0: K, z1: K };
    const selection = (optionId: string) => ({ optionId, alpha: K2, beta: K, proof01 });
    const ballot = {
      electionId: 'e1',
      countyId: 'pine',
      styleId: 'pine',
      contests: [
        {
          contestId: 'sheriff-pine',
          selections: [selection('spruce'), selection('skip')],
          sumProof: { a: K, b: K, z: K },
        },
      ],
    };
    const webauthn = {
      credentialId: CRED,
      authenticatorData: 'A'.repeat(50),
      clientDataJSON: 'eyJ9',
      signature: 'AAAA',
    };
    const req = { electionId: 'e1', countyId: 'pine', alias: ALIAS, ballot, tc: K, webauthn };
    ok(SpoiledRequestSchema, req);
    // signed by the voting passkey: no spoil without the alias and the assertion (S38)
    bad(SpoiledRequestSchema, { electionId: 'e1', countyId: 'pine', tc: K });
    for (const key of ['alias', 'ballot', 'webauthn'] as const) {
      const { [key]: _dropped, ...rest } = req;
      bad(SpoiledRequestSchema, rest, key);
    }
    // the ballot must be for the claimed election and county
    bad(SpoiledRequestSchema, { ...req, ballot: { ...ballot, countyId: 'cedar' } });
    bad(SpoiledRequestSchema, { ...req, ballot: { ...ballot, electionId: 'e2' } });
    // the revealed randomness never travels with it (spec deviation 9)
    bad(SpoiledRequestSchema, { ...req, secrets: {} });
    bad(SpoiledRequestSchema, { ...req, seq: 1 });
    const answer = {
      tier: 'pine',
      electionId: 'e1',
      countyId: 'pine',
      tc: K,
      boardSeq: 5,
      spoiledAt: T0,
    };
    ok(SpoiledResponseSchema, answer);
    bad(SpoiledResponseSchema, { ...answer, spoiledAt: 'now' });
  });
});

describe('GET /ballots/:tc (Check my vote)', () => {
  const active = {
    format: BALLOT_CHECK_FORMAT,
    tier: 'aurora',
    tc: K,
    electionId: 'e1',
    countyId: 'pine',
    status: 'active',
    confirmation: confirmation('aurora'),
    boardSeq: 7,
  };
  test('params', () => {
    ok(BallotCheckParamsSchema, { tc: K });
    bad(BallotCheckParamsSchema, { tc: 'x' });
  });
  test('active, superseded and spoiled', () => {
    ok(BallotCheckSchema, active);
    ok(BallotCheckSchema, { ...active, status: 'superseded' });
    ok(BallotCheckSchema, { ...active, status: 'spoiled', confirmation: null });
  });
  test('a confirmation exactly when not spoiled, and it must describe this answer', () => {
    bad(BallotCheckSchema, { ...active, confirmation: null });
    bad(BallotCheckSchema, { ...active, status: 'spoiled' });
    bad(BallotCheckSchema, { ...active, confirmation: confirmation('aurora', { tc: K2 }) });
    bad(BallotCheckSchema, { ...active, confirmation: confirmation('federal') });
    bad(BallotCheckSchema, {
      ...active,
      confirmation: confirmation('aurora', { electionId: 'e2' }),
    });
    bad(BallotCheckSchema, {
      ...active,
      confirmation: confirmation('aurora', { countyId: 'cedar' }),
    });
    bad(BallotCheckSchema, { ...active, confirmation: confirmation('aurora', { boardSeq: 8 }) });
    bad(BallotCheckSchema, { ...active, status: 'counted' });
    bad(BallotCheckSchema, { ...active, extra: 1 });
  });
});

describe('POST /alerts/mismatch', () => {
  const claim = { electionId: 'e1', countyId: 'pine', alias: ALIAS, seq: 1, tc: K };
  test('request and answer', () => {
    ok(MismatchClaimSchema, claim);
    bad(MismatchClaimSchema, { ...claim, seq: 0 });
    ok(MismatchReportRequestSchema, { claim, reported: confirmation('aurora', { tc: K2 }) });
    bad(MismatchReportRequestSchema, { claim });
    bad(MismatchReportRequestSchema, {
      claim,
      reported: { ...confirmation('aurora'), signature: 'x' },
    });
    ok(MismatchReportResponseSchema, { tier: 'pine', recorded: true, alertId: 3, boardSeq: 9 });
    ok(MismatchReportResponseSchema, { tier: 'pine', recorded: false, alertId: 3, boardSeq: 9 });
    ok(MismatchReportResponseSchema, {
      tier: 'pine',
      recorded: false,
      alertId: null,
      boardSeq: null,
    });
    bad(MismatchReportResponseSchema, { tier: 'pine', recorded: true, alertId: 0, boardSeq: 9 });
  });
});

describe('the receipt', () => {
  const receipt = {
    format: RECEIPT_FORMAT,
    electionId: 'e1',
    countyId: 'pine',
    alias: ALIAS,
    seq: 1,
    tc: K,
    trackingCode: TRACKING,
    issuedAt: T1,
    confirmations: {
      county: confirmation('pine'),
      state: confirmation('aurora'),
      federal: confirmation('federal'),
    },
  };
  test('a valid receipt', () => {
    ok(ReceiptSchema, receipt);
  });
  test('never a choice: strict at every level', () => {
    bad(ReceiptSchema, { ...receipt, choice: 'spruce' });
    bad(ReceiptSchema, { ...receipt, choices: { 'sheriff-pine': 'spruce' } });
    bad(ReceiptSchema, { ...receipt, secrets: {} });
    bad(ReceiptSchema, {
      ...receipt,
      confirmations: { ...receipt.confirmations, choice: 'spruce' },
    });
  });
  test('every confirmation matches the receipt; three different tiers', () => {
    for (const [key, value] of [
      ['electionId', 'e2'],
      ['countyId', 'cedar'],
      ['alias', ALIAS2],
      ['seq', 2],
      ['tc', K2],
    ] as const) {
      bad(
        ReceiptSchema,
        {
          ...receipt,
          confirmations: {
            ...receipt.confirmations,
            state: confirmation('aurora', { [key]: value }),
          },
        },
        key,
      );
    }
    bad(ReceiptSchema, {
      ...receipt,
      confirmations: { ...receipt.confirmations, federal: confirmation('aurora') },
    });
    bad(ReceiptSchema, { ...receipt, trackingCode: 'ABCD' });
    bad(ReceiptSchema, { ...receipt, format: 'vs-receipt/v2' });
  });
});
