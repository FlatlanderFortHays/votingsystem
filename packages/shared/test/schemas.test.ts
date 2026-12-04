import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { z } from 'zod';
import {
  AlertBodySchema,
  AlertListSchema,
  AlertQuerySchema,
  AliasSchema,
  B64u32Schema,
  B64u64Schema,
  BallotSecretsSchema,
  BallotStyleSpecSchema,
  BOARD_ENTRY_TYPES,
  BoardBodySchemas,
  BoardEntryWireSchema,
  BoardHeadSchema,
  BoardPageSchema,
  BoardQuerySchema,
  RosterCredentialSchema,
  RosterEntryWireSchema,
  CastRequestSchema,
  CiphertextSchema,
  ConfirmationSchema,
  DecryptionShareSchema,
  ElectionManifestSchema,
  EncryptedBallotSchema,
  ErrorBodySchema,
  HealthSchema,
  IsoTimestampSchema,
  ReconcileQuerySchema,
  ReconcileSnapshotSchema,
  ReconcileStatusSchema,
  ReconcileTcListSchema,
  RECONCILE_TC_LIST_MAX,
  SeqSchema,
  SignedConfirmationSchema,
  SignedManifestSchema,
  TierKeyFileSchema,
  TrusteePublicKeySchema,
  validateBoardBody,
  ballotStyleSpecFromManifest,
  type BoardEntryType,
} from '../src/index.js';

const K = 'A'.repeat(43); // canonical 32 bytes
const K2 = `${'B'.repeat(42)}E`; // canonical 32 bytes
const SIG = 'A'.repeat(86); // canonical 64 bytes
const ALIAS = 'AAECAwQFBgcICQoLDA0ODw';
const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';

const proof01 = { a0: K, b0: K, a1: K, b1: K, c0: K, c1: K, z0: K, z1: K };
const selection = (optionId: string) => ({ optionId, alpha: K2, beta: K, proof01 });
const ballot = {
  electionId: 'demo-2026',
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
const castRequest = {
  electionId: 'demo-2026',
  countyId: 'pine',
  alias: ALIAS,
  seq: 1,
  ballot,
  tc: K,
  webauthn: {
    credentialId: 'abc',
    authenticatorData: 'A'.repeat(50),
    clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0',
    signature: 'MEUCIQ',
  },
};
const trustee = { trusteeId: 'pine', publicKey: K2, pok: { a: K, z: K } };
const share = {
  trusteeId: 'pine',
  countyId: 'pine',
  contestId: 'sheriff-pine',
  optionId: 'spruce',
  share: K,
  proof: { a: K, b: K, z: K },
};
const manifest = {
  version: 1,
  electionId: 'demo-2026',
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
  trustees: [trustee],
  jointKey: K2,
  tierPublicKeys: [{ tierId: 'federal', publicKey: K }],
};
const alertBase = {
  electionId: 'demo-2026',
  countyId: 'pine',
  observer: 'pine',
  detectedAt: T0,
};
const digest = {
  ballotCount: 1,
  submissionCount: 1,
  activeSetHash: K,
  submissionSetHash: K,
  totalsHash: K,
};
const alerts = {
  missing_ballot: {
    kind: 'missing_ballot',
    ...alertBase,
    peer: 'aurora',
    alias: ALIAS,
    seq: 1,
    tc: K,
  },
  extra_ballot: { kind: 'extra_ballot', ...alertBase, peer: 'aurora', alias: ALIAS, seq: 1, tc: K },
  conflicting_ballot: {
    kind: 'conflicting_ballot',
    ...alertBase,
    peer: 'aurora',
    alias: ALIAS,
    seq: 1,
    tcHere: K,
    tcPeer: K2,
  },
  totals_mismatch: {
    kind: 'totals_mismatch',
    ...alertBase,
    peer: 'federal',
    totalsHashHere: K,
    totalsHashPeer: K2,
  },
  snapshot_mismatch: {
    kind: 'snapshot_mismatch',
    ...alertBase,
    peer: 'federal',
    digestHere: digest,
    digestPeer: { ...digest, ballotCount: 2 },
  },
  peer_unreachable: {
    kind: 'peer_unreachable',
    ...alertBase,
    peer: 'aurora',
    since: T0,
    reason: 'http_503',
  },
  diff_overflow: {
    kind: 'diff_overflow',
    ...alertBase,
    peer: 'aurora',
    itemCount: 5000,
    recordedLimit: 100,
  },
  equivocation: {
    kind: 'equivocation',
    ...alertBase,
    alias: ALIAS,
    seq: 1,
    tcStored: K,
    tcSubmitted: K2,
  },
  confirmation_mismatch: {
    kind: 'confirmation_mismatch',
    ...alertBase,
    peer: 'aurora',
    alias: ALIAS,
    seq: 1,
    tcCast: K,
    confirmation: {
      confirmation: {
        tier: 'aurora',
        electionId: 'demo-2026',
        countyId: 'pine',
        alias: ALIAS,
        seq: 1,
        tc: K2,
        boardSeq: 9,
        receivedAt: T0,
      },
      signature: SIG,
    },
  },
  stored_ballot_invalid: {
    kind: 'stored_ballot_invalid',
    ...alertBase,
    alias: ALIAS,
    seq: 2,
    tc: K,
  },
};
const credential = { credentialId: 'abc', publicKey: 'pQECAyYgASFY', algorithm: -7 };
const boardBodies: Record<BoardEntryType, unknown> = {
  manifest: { manifest, signature: SIG },
  state_change: {
    electionId: 'demo-2026',
    from: null,
    to: 'DRAFT',
    at: T0,
    federal: {
      record: {
        version: 1,
        electionId: 'demo-2026',
        seq: 1,
        from: null,
        to: 'DRAFT',
        at: T0,
        manifestHash: null,
        prevRecordHash: null,
      },
      signature: SIG,
    },
  },
  roster_entry: {
    electionId: 'demo-2026',
    countyId: 'pine',
    alias: ALIAS,
    credentials: [credential],
  },
  credential_enroll: { countyId: 'pine', role: 'voter', via: 'enrollment_code' },
  credential_revoke: { countyId: 'pine', role: 'voter', reason: 'recovery', credentials: 2 },
  ballot_cast: { electionId: 'demo-2026', countyId: 'pine', alias: ALIAS, seq: 1, tc: K },
  ballot_spoiled: { electionId: 'demo-2026', countyId: 'pine', tc: K },
  alert: alerts.extra_ballot,
  decryption_share: {
    format: 'vs-decryption-shares/v1',
    electionId: 'demo-2026',
    trusteeId: 'pine',
    basisHash: K,
    shares: [share],
  },
  result: {
    format: 'vs-result/v1',
    electionId: 'demo-2026',
    countyId: 'pine',
    tier: 'pine',
    basisHash: K,
    status: 'counted',
    totalsHash: K,
    ballotCount: 3,
    contests: [{ contestId: 'sheriff-pine', options: [{ optionId: 'spruce', count: 3 }] }],
    reason: null,
  },
  alias_links_deleted: { electionId: 'demo-2026', countyId: 'pine', deleted: 12, at: T1 },
  demo_year: { record: { format: 'vs-demo-year/v1', year: 2027, at: T1 }, signature: SIG },
  count_basis: {
    basis: {
      format: 'vs-count-basis/v1',
      electionId: 'demo-2026',
      manifestHash: K,
      tallyingRecordHash: K2,
      at: T1,
      counties: [
        {
          countyId: 'pine',
          observations: [
            { role: 'county', tier: 'pine', status: 'ok', digest, asOf: T1, detail: null },
            { role: 'state', tier: 'aurora', status: 'ok', digest, asOf: T1, detail: null },
            {
              role: 'federal',
              tier: 'federal',
              status: 'unreachable',
              digest: null,
              asOf: null,
              detail: 'timeout',
            },
          ],
          outcome: 'two_of_three',
          oddTier: 'federal',
          reason: null,
          agreed: digest,
          totals: {
            electionId: 'demo-2026',
            countyId: 'pine',
            contests: [
              {
                contestId: 'sheriff-pine',
                options: [{ optionId: 'spruce', alpha: K, beta: K2, ballotCount: 1 }],
              },
            ],
          },
        },
      ],
    },
    signature: SIG,
  },
};
const wireEntry = (entryType: BoardEntryType, body: unknown) => ({
  seq: 1,
  prevHash: K,
  entryType,
  body,
  entryHash: K2,
  sig: SIG,
  createdAt: T0,
});
const snapshot = {
  tier: 'pine',
  electionId: 'demo-2026',
  countyId: 'pine',
  ...digest,
  asOf: T0,
};
const pair = {
  electionId: 'demo-2026',
  countyId: 'pine',
  peer: 'aurora',
  state: 'match',
  since: T0,
  lastCheckedAt: T1,
  detail: null,
  pendingItems: 0,
  alertsRecorded: 0,
};

const samples: [string, z.ZodType, Record<string, unknown>][] = [
  ['Ciphertext', CiphertextSchema, { alpha: K, beta: K2 }],
  ['EncryptedBallot', EncryptedBallotSchema, ballot],
  ['CastRequest', CastRequestSchema, castRequest],
  ['TrusteePublicKey', TrusteePublicKeySchema, trustee],
  ['DecryptionShare', DecryptionShareSchema, share],
  [
    'BallotSecrets',
    BallotSecretsSchema,
    {
      electionId: 'demo-2026',
      countyId: 'pine',
      styleId: 'pine',
      contests: [
        {
          contestId: 'sheriff-pine',
          selections: [
            { optionId: 'spruce', m: 1, r: K2 },
            { optionId: 'skip', m: 0, r: K2 },
          ],
        },
      ],
    },
  ],
  [
    'BallotStyleSpec',
    BallotStyleSpecSchema,
    {
      styleId: 'pine',
      countyId: 'pine',
      contests: [{ contestId: 'sheriff-pine', selections: 1, options: ['spruce', 'skip'] }],
    },
  ],
  ['ElectionManifest', ElectionManifestSchema, manifest],
  ['SignedManifest', SignedManifestSchema, { manifest, signature: SIG }],
  [
    'Confirmation',
    ConfirmationSchema,
    {
      tier: 'pine',
      electionId: 'demo-2026',
      countyId: 'pine',
      alias: ALIAS,
      seq: 1,
      tc: K,
      boardSeq: 7,
      receivedAt: T0,
    },
  ],
  ['ReconcileSnapshot', ReconcileSnapshotSchema, snapshot],
  [
    'ReconcileTcList',
    ReconcileTcListSchema,
    {
      tier: 'pine',
      electionId: 'demo-2026',
      countyId: 'pine',
      entries: [{ alias: ALIAS, seq: 1, tc: K }],
      asOf: T0,
    },
  ],
  ['ReconcileStatus', ReconcileStatusSchema, { tier: 'pine', pairs: [pair] }],
  ['ReconcileQuery', ReconcileQuerySchema, { election: 'demo-2026', county: 'pine' }],
  [
    'AlertList',
    AlertListSchema,
    {
      tier: 'pine',
      alerts: [{ id: 1, status: 'open', createdAt: T0, boardSeq: 3, body: alerts.missing_ballot }],
    },
  ],
  ['ErrorBody', ErrorBodySchema, { error: 'not_found' }],
  ['Health', HealthSchema, { status: 'ok', tier: 'pine', kind: 'county', db: 'ok', boardSeq: 0 }],
  ['BoardHead', BoardHeadSchema, { tier: 'pine', seq: 0, entryHash: K, sig: null }],
  [
    'BoardPage',
    BoardPageSchema,
    {
      tier: 'pine',
      entries: [wireEntry('ballot_cast', boardBodies.ballot_cast)],
      head: { seq: 1, entryHash: K2 },
    },
  ],
  [
    'TierKeyFile',
    TierKeyFileSchema,
    {
      format: 'vs-tier-key/v1',
      tierId: 'pine',
      algorithm: 'Ed25519',
      secretKey: K,
      publicKey: K2,
      createdAt: T0,
    },
  ],
];

describe('valid samples parse; strict objects reject extra keys', () => {
  for (const [name, schema, value] of samples) {
    test(name, () => {
      assert.ok(schema.safeParse(value).success, `${name} should parse`);
      assert.equal(schema.safeParse({ ...value, extra: 1 }).success, false, `${name} extra key`);
    });
  }

  test('nested strict objects reject extra keys', () => {
    const bad = structuredClone(ballot);
    Object.assign(bad.contests[0]!.selections[0]!.proof01, { extra: K });
    assert.equal(EncryptedBallotSchema.safeParse(bad).success, false);
  });
});

describe('primitive formats', () => {
  test('base64url regexes accept canonical spellings only', () => {
    assert.ok(B64u32Schema.safeParse(K).success);
    assert.ok(B64u32Schema.safeParse(`${'_'.repeat(42)}w`).success);
    assert.equal(B64u32Schema.safeParse(`${'A'.repeat(42)}x`).success, false); // nonzero tail bits
    assert.equal(B64u32Schema.safeParse(`${'A'.repeat(42)}B`).success, false);
    assert.equal(B64u32Schema.safeParse('A'.repeat(42)).success, false);
    assert.equal(B64u32Schema.safeParse('A'.repeat(44)).success, false);
    assert.equal(B64u32Schema.safeParse(`${'A'.repeat(42)}=`).success, false);
    assert.ok(AliasSchema.safeParse(ALIAS).success);
    assert.equal(AliasSchema.safeParse(`${'A'.repeat(21)}B`).success, false);
    assert.equal(AliasSchema.safeParse('A'.repeat(23)).success, false);
    assert.ok(B64u64Schema.safeParse(SIG).success);
    assert.equal(B64u64Schema.safeParse(`${'A'.repeat(85)}B`).success, false);
  });

  test('IsoTimestampSchema requires milliseconds and Z', () => {
    assert.ok(IsoTimestampSchema.safeParse(T0).success);
    assert.equal(IsoTimestampSchema.safeParse('2026-12-01T00:00:00Z').success, false);
    assert.equal(IsoTimestampSchema.safeParse('2026-12-01T00:00:00.000+01:00').success, false);
    assert.equal(IsoTimestampSchema.safeParse(new Date(0).toISOString()).success, true);
  });

  test('SeqSchema', () => {
    assert.ok(SeqSchema.safeParse(1).success);
    assert.ok(SeqSchema.safeParse(1_000_000).success);
    for (const bad of [0, 1.5, 1_000_001, '1'])
      assert.equal(SeqSchema.safeParse(bad).success, false);
  });
});

describe('CastRequestSchema', () => {
  test('rejects a ballot whose electionId or countyId differs', () => {
    const otherElection = { ...castRequest, ballot: { ...ballot, electionId: 'other' } };
    const otherCounty = { ...castRequest, ballot: { ...ballot, countyId: 'cedar' } };
    assert.equal(CastRequestSchema.safeParse(otherElection).success, false);
    assert.equal(CastRequestSchema.safeParse(otherCounty).success, false);
  });
});

describe('alerts', () => {
  for (const [kind, body] of Object.entries(alerts)) {
    test(`${kind} parses`, () => {
      assert.ok(AlertBodySchema.safeParse(body).success);
    });
  }

  test('peer_unreachable reasons are the pair-status failure details only', () => {
    for (const reason of ['timeout', 'network', 'bad_response', 'http_500', 'http_404']) {
      assert.ok(AlertBodySchema.safeParse({ ...alerts.peer_unreachable, reason }).success, reason);
    }
    for (const reason of ['', 'http_5000', 'http_abc', 'refused', 'timeout ']) {
      assert.equal(
        AlertBodySchema.safeParse({ ...alerts.peer_unreachable, reason }).success,
        false,
        reason,
      );
    }
  });

  test('confirmation_mismatch carries a signed confirmation as evidence', () => {
    const body = alerts.confirmation_mismatch;
    assert.equal(
      AlertBodySchema.safeParse({ ...body, confirmation: { ...body.confirmation, signature: 'x' } })
        .success,
      false,
    );
    assert.equal(
      AlertBodySchema.safeParse({ ...body, confirmation: body.confirmation.confirmation }).success,
      false,
    );
    const withoutTc: Record<string, unknown> = { ...body };
    delete withoutTc.tcCast;
    assert.equal(AlertBodySchema.safeParse(withoutTc).success, false);
  });

  test('unknown kind fails; fields of another kind fail', () => {
    assert.equal(
      AlertBodySchema.safeParse({ ...alerts.extra_ballot, kind: 'lost_ballot' }).success,
      false,
    );
    assert.equal(
      AlertBodySchema.safeParse({ ...alerts.totals_mismatch, kind: 'extra_ballot' }).success,
      false,
    );
  });
});

describe('ReconcileTcListSchema', () => {
  const list = (entries: unknown[]) => ({
    tier: 'pine',
    electionId: 'demo-2026',
    countyId: 'pine',
    entries,
    asOf: T0,
  });
  test('rejects a repeated (alias, seq) or tc; distinct entries parse', () => {
    const a = { alias: ALIAS, seq: 1, tc: K };
    assert.ok(ReconcileTcListSchema.safeParse(list([a, { alias: ALIAS, seq: 2, tc: K2 }])).success);
    assert.equal(ReconcileTcListSchema.safeParse(list([a, { ...a, tc: K2 }])).success, false);
    assert.equal(ReconcileTcListSchema.safeParse(list([a, { ...a, seq: 2 }])).success, false);
  });
  test('rejects a seq above 1,000,000 and more than RECONCILE_TC_LIST_MAX entries', () => {
    const big = { alias: ALIAS, seq: 1_000_001, tc: K };
    assert.equal(ReconcileTcListSchema.safeParse(list([big])).success, false);
    const many = Array.from({ length: RECONCILE_TC_LIST_MAX + 1 }, (_, i) => ({
      alias: ALIAS,
      seq: i + 1,
      tc: K,
    }));
    assert.equal(ReconcileTcListSchema.safeParse(list(many)).success, false);
  });
});

describe('board entries', () => {
  test('every entry type has a body schema and a valid sample', () => {
    assert.equal(BOARD_ENTRY_TYPES.length, 13);
    assert.equal(BOARD_ENTRY_TYPES[12], 'count_basis'); // Phase 5b, appended last
    assert.deepEqual(Object.keys(BoardBodySchemas).sort(), [...BOARD_ENTRY_TYPES].sort());
    for (const t of BOARD_ENTRY_TYPES) {
      assert.deepEqual(validateBoardBody(t, boardBodies[t]), { ok: true }, t);
      assert.ok(BoardEntryWireSchema.safeParse(wireEntry(t, boardBodies[t])).success, t);
    }
  });

  test('BoardEntryWireSchema checks the body against entryType', () => {
    assert.equal(
      BoardEntryWireSchema.safeParse(wireEntry('ballot_cast', boardBodies.state_change)).success,
      false,
    );
    assert.equal(
      BoardEntryWireSchema.safeParse({ ...wireEntry('ballot_cast', {}), entryType: 'nope' })
        .success,
      false,
    );
  });

  test('Phase 5b bodies: decryption_share, result and count_basis are the count shapes', () => {
    // The pre-5b shapes (one share per entry; a result without status) are refused.
    assert.equal(
      validateBoardBody('decryption_share', { electionId: 'demo-2026', share }).ok,
      false,
    );
    assert.equal(
      validateBoardBody('result', {
        electionId: 'demo-2026',
        countyId: 'pine',
        contests: [{ contestId: 'sheriff-pine', options: [{ optionId: 'spruce', count: 3 }] }],
      }).ok,
      false,
    );
    const shares = boardBodies.decryption_share as Record<string, unknown>;
    assert.equal(
      validateBoardBody('decryption_share', { ...shares, trusteeId: 'aurora' }).ok,
      false,
      'every share is of the entry trustee',
    );
    assert.equal(
      validateBoardBody('decryption_share', { ...shares, shares: [share, share] }).ok,
      false,
      'a target once',
    );
    assert.equal(validateBoardBody('decryption_share', { ...shares, shares: [] }).ok, false);
    const result = boardBodies.result as Record<string, unknown>;
    assert.equal(validateBoardBody('result', { ...result, contests: null }).ok, false);
    assert.equal(
      validateBoardBody('result', {
        ...result,
        status: 'disputed',
        contests: null,
        reason: 'totals_differ',
      }).ok,
      true,
    );
    const signed = boardBodies.count_basis as { basis: Record<string, unknown>; signature: string };
    assert.equal(validateBoardBody('count_basis', signed.basis).ok, false, 'signed form only');
    assert.equal(
      validateBoardBody('count_basis', { ...signed, basis: { ...signed.basis, format: 'v2' } }).ok,
      false,
    );
  });

  test('alias_links_deleted: counts only, strict', () => {
    const body = boardBodies.alias_links_deleted as Record<string, unknown>;
    assert.equal(validateBoardBody('alias_links_deleted', { ...body, deleted: -1 }).ok, false);
    assert.equal(validateBoardBody('alias_links_deleted', { ...body, alias: ALIAS }).ok, false);
    assert.equal(validateBoardBody('alias_links_deleted', { ...body, at: 'now' }).ok, false);
  });

  test('roster_entry: RosterEntryWireSchema and RosterCredentialSchema', () => {
    assert.ok(RosterCredentialSchema.safeParse(credential).success);
    assert.equal(RosterCredentialSchema.safeParse({ ...credential, extra: 1 }).success, false);
    const entry = wireEntry('roster_entry', boardBodies.roster_entry);
    assert.ok(RosterEntryWireSchema.safeParse(entry).success);
    assert.equal(
      RosterEntryWireSchema.safeParse(wireEntry('ballot_cast', boardBodies.ballot_cast)).success,
      false,
    );
    const body = boardBodies.roster_entry as { credentials: unknown[] };
    assert.equal(
      validateBoardBody('roster_entry', { ...body, credentials: [] }).ok,
      false,
      'at least one credential',
    );
    assert.equal(
      validateBoardBody('roster_entry', { ...body, credentials: Array(11).fill(credential) }).ok,
      false,
      'at most ten credentials',
    );
  });

  test('validateBoardBody reports problems', () => {
    const r = validateBoardBody('ballot_cast', { ...(boardBodies.ballot_cast as object), seq: 0 });
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.message, /seq/);
    assert.equal(validateBoardBody('state_change', null).ok, false);
  });
});

describe('ElectionManifestSchema refinements', () => {
  const bad = (mutate: (m: typeof manifest) => void): boolean => {
    const m = structuredClone(manifest);
    mutate(m);
    return ElectionManifestSchema.safeParse(m).success;
  };

  test('each rule', () => {
    assert.equal(
      bad((m) => (m.closesAt = m.opensAt)),
      false,
    );
    assert.equal(
      bad((m) => m.contests.push(structuredClone(m.contests[0]!))),
      false,
    );
    assert.equal(
      bad((m) => (m.contests[0]!.options[0]!.optionId = 'skip')),
      false,
    );
    // Skip is an ordinary option since Phase 4a: a contest without one is fine.
    assert.equal(
      bad((m) => (m.contests[0]!.options[1]!.optionId = 'none')),
      true,
    );
    assert.equal(
      bad((m) => m.ballotStyles.push({ styleId: 'pine', countyId: 'cedar', contestIds: ['x'] })),
      false,
    );
    assert.equal(
      bad((m) =>
        m.ballotStyles.push({ styleId: 'p2', countyId: 'pine', contestIds: ['sheriff-pine'] }),
      ),
      false,
    );
    assert.equal(
      bad((m) => (m.ballotStyles[0]!.contestIds = ['unknown'])),
      false,
    );
    assert.equal(
      bad((m) => m.trustees.push(structuredClone(trustee))),
      false,
    );
    assert.equal(
      bad((m) => m.tierPublicKeys.push({ tierId: 'federal', publicKey: K2 })),
      false,
    );
    assert.equal(
      bad(() => undefined),
      true,
    );
  });

  test('ballotStyleSpecFromManifest', () => {
    const m = ElectionManifestSchema.parse(manifest);
    assert.deepEqual(ballotStyleSpecFromManifest(m, 'pine'), {
      styleId: 'pine',
      countyId: 'pine',
      contests: [{ contestId: 'sheriff-pine', selections: 1, options: ['spruce', 'skip'] }],
    });
    assert.throws(() => ballotStyleSpecFromManifest(m, 'cedar'), /no ballot style/);
  });
});

describe('query schemas', () => {
  test('BoardQuerySchema coerces and defaults', () => {
    assert.deepEqual(BoardQuerySchema.parse({}), { after: 0, limit: 100 });
    assert.deepEqual(BoardQuerySchema.parse({ after: '5', limit: '500' }), {
      after: 5,
      limit: 500,
    });
    for (const q of [{ after: '-1' }, { limit: '0' }, { limit: '501' }, { limit: 'x' }]) {
      assert.equal(BoardQuerySchema.safeParse(q).success, false, JSON.stringify(q));
    }
  });

  test('AlertQuerySchema', () => {
    assert.deepEqual(AlertQuerySchema.parse({ county: 'pine' }), { county: 'pine', limit: 100 });
    assert.equal(AlertQuerySchema.safeParse({ county: 'Pine' }).success, false);
  });

  test('SignedConfirmationSchema', () => {
    assert.equal(
      SignedConfirmationSchema.safeParse({ confirmation: {}, signature: SIG }).success,
      false,
    );
  });
});
