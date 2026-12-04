// Phase 3 wire shapes (spec 4): lifecycle records, the federal election API, per-tier status, the
// state_change board body, trustee share files and the admin role / purpose.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { z } from 'zod';
import {
  BoardBodySchemas,
  CloseElectionRequestSchema,
  CreateElectionRequestSchema,
  ELECTION_STATE_ORDER,
  ElectionDetailSchema,
  ElectionListSchema,
  ElectionRecordSchema,
  ElectionStateSchema,
  ElectionSummarySchema,
  EnrollmentPurposeSchema,
  FinalizeManifestRequestSchema,
  MAX_ELECTION_RECORDS,
  nextElectionState,
  PrincipalRoleSchema,
  SignedElectionRecordSchema,
  stateRequiresManifest,
  TierElectionStatusSchema,
  TrusteeShareFileSchema,
  TrusteeSlotSchema,
  VIA_FOR_PURPOSE,
  validateBoardBody,
} from '../src/index.js';

const K = 'A'.repeat(43); // canonical 32 bytes
const K2 = `${'B'.repeat(42)}E`; // canonical 32 bytes
const NON_CANONICAL = `${'A'.repeat(42)}B`; // leftover bits set
const SIG = 'A'.repeat(86); // canonical 64 bytes
const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';

const ok = (schema: z.ZodType, value: unknown): void => {
  const r = schema.safeParse(value);
  assert.equal(r.success, true, r.success ? '' : JSON.stringify(r.error.issues));
};
const bad = (schema: z.ZodType, value: unknown): void => {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
};

const record1 = {
  version: 1,
  electionId: 'demo-2026',
  seq: 1,
  from: null,
  to: 'DRAFT',
  at: T0,
  manifestHash: null,
  prevRecordHash: null,
};
const record3 = {
  version: 1,
  electionId: 'demo-2026',
  seq: 3,
  from: 'KEY_CEREMONY',
  to: 'OPEN',
  at: T1,
  manifestHash: K,
  prevRecordHash: K2,
};
const signed1 = { record: record1, signature: SIG };
const trustee = { trusteeId: 'pine', publicKey: K2, pok: { a: K, z: K } };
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
const summary = {
  electionId: 'demo-2026',
  state: 'DRAFT',
  manifestHash: null,
  createdAt: T0,
  updatedAt: T0,
};
const detail = {
  electionId: 'demo-2026',
  title: 'Demo',
  includeOptional: [],
  state: 'DRAFT',
  createdAt: T0,
  updatedAt: T0,
  trustees: [
    { trusteeId: 'federal', key: null, uploadedAt: null },
    { trusteeId: 'pine', key: trustee, uploadedAt: T0 },
  ],
  manifest: null,
  manifestHash: null,
  records: [signed1],
};
const status = {
  tier: 'pine',
  electionId: 'demo-2026',
  state: 'DRAFT',
  manifestHash: null,
  lastRecord: signed1,
  lastRecordBoardSeq: 3,
  updatedAt: T0,
};
const shareFile = {
  format: 'vs-trustee-share/v1',
  electionId: 'demo-2026',
  trusteeId: 'pine',
  secretScalar: K2,
  publicKey: K,
  createdAt: T0,
};
const stateChange = { electionId: 'demo-2026', from: null, to: 'DRAFT', at: T0, federal: signed1 };

describe('lifecycle order helpers', () => {
  it('ELECTION_STATE_ORDER is the enum order and MAX_ELECTION_RECORDS its length', () => {
    assert.deepEqual(ELECTION_STATE_ORDER, ElectionStateSchema.options);
    assert.equal(MAX_ELECTION_RECORDS, ELECTION_STATE_ORDER.length);
  });

  it('nextElectionState walks the lifecycle and stops after CERTIFIED', () => {
    assert.equal(nextElectionState(null), 'DRAFT');
    assert.equal(nextElectionState('DRAFT'), 'KEY_CEREMONY');
    assert.equal(nextElectionState('KEY_CEREMONY'), 'OPEN');
    assert.equal(nextElectionState('OPEN'), 'CLOSED');
    assert.equal(nextElectionState('CLOSED'), 'TALLYING');
    assert.equal(nextElectionState('TALLYING'), 'CERTIFIED');
    assert.equal(nextElectionState('CERTIFIED'), null);
  });

  it('stateRequiresManifest from OPEN on', () => {
    assert.deepEqual(
      ELECTION_STATE_ORDER.map((s) => stateRequiresManifest(s)),
      [false, false, true, true, true, true],
    );
  });
});

describe('ElectionRecordSchema / SignedElectionRecordSchema', () => {
  it('accepts valid records', () => {
    ok(ElectionRecordSchema, record1);
    ok(ElectionRecordSchema, record3);
    ok(SignedElectionRecordSchema, signed1);
  });

  it('rejects unknown keys, bad ids, bad hashes, bad seq and bad signatures', () => {
    bad(ElectionRecordSchema, { ...record1, extra: 1 });
    bad(ElectionRecordSchema, { ...record1, version: 2 });
    bad(ElectionRecordSchema, { ...record1, electionId: 'Demo 2026' });
    bad(ElectionRecordSchema, { ...record1, seq: 0 });
    bad(ElectionRecordSchema, { ...record1, seq: 7 });
    bad(ElectionRecordSchema, { ...record1, seq: 1.5 });
    bad(ElectionRecordSchema, { ...record1, to: 'ARCHIVED' });
    bad(ElectionRecordSchema, { ...record1, at: '2026-12-01T00:00:00Z' });
    bad(ElectionRecordSchema, { ...record3, manifestHash: NON_CANONICAL });
    bad(ElectionRecordSchema, { ...record3, prevRecordHash: 'short' });
    bad(SignedElectionRecordSchema, { ...signed1, signature: K });
    bad(SignedElectionRecordSchema, { ...signed1, extra: true });
  });
});

describe('federal election API schemas', () => {
  it('TrusteeSlotSchema', () => {
    ok(TrusteeSlotSchema, { trusteeId: 'pine', key: trustee, uploadedAt: T0 });
    ok(TrusteeSlotSchema, { trusteeId: 'pine', key: null, uploadedAt: null });
    bad(TrusteeSlotSchema, { trusteeId: 'Pine', key: null, uploadedAt: null });
    bad(TrusteeSlotSchema, {
      trusteeId: 'pine',
      key: { trusteeId: 'pine', publicKey: K2 },
      uploadedAt: T0,
    });
  });

  it('ElectionSummarySchema / ElectionListSchema', () => {
    ok(ElectionSummarySchema, summary);
    ok(ElectionSummarySchema, { ...summary, state: 'OPEN', manifestHash: K });
    bad(ElectionSummarySchema, { ...summary, extra: 1 });
    bad(ElectionSummarySchema, { ...summary, manifestHash: NON_CANONICAL });
    ok(ElectionListSchema, { tier: 'federal', elections: [summary] });
    ok(ElectionListSchema, { tier: 'federal', elections: [] });
    bad(ElectionListSchema, { tier: 'federal', elections: Array(101).fill(summary) });
    bad(ElectionListSchema, { tier: 'Federal', elections: [] });
  });

  it('ElectionDetailSchema: manifestHash present exactly when manifest is', () => {
    ok(ElectionDetailSchema, detail);
    ok(ElectionDetailSchema, {
      ...detail,
      state: 'KEY_CEREMONY',
      manifest: { manifest, signature: SIG },
      manifestHash: K,
    });
    bad(ElectionDetailSchema, { ...detail, manifestHash: K });
    bad(ElectionDetailSchema, { ...detail, manifest: { manifest, signature: SIG } });
    bad(ElectionDetailSchema, { ...detail, records: [] });
    bad(ElectionDetailSchema, { ...detail, records: Array(7).fill(signed1) });
    bad(ElectionDetailSchema, { ...detail, trustees: [] });
    bad(ElectionDetailSchema, { ...detail, extra: 1 });
    bad(ElectionDetailSchema, { ...detail, title: '' });
  });

  it('ElectionDetailSchema: includeOptional (unsigned record of the create request)', () => {
    ok(ElectionDetailSchema, {
      ...detail,
      includeOptional: [{ contestId: 'president', optionId: 'team-c' }],
    });
    const { includeOptional: _omit, ...withoutIncludeOptional } = detail;
    bad(ElectionDetailSchema, withoutIncludeOptional);
    bad(ElectionDetailSchema, { ...detail, includeOptional: [{ contestId: 'president' }] });
    bad(ElectionDetailSchema, {
      ...detail,
      includeOptional: [{ contestId: 'president', optionId: 'team-c', extra: 1 }],
    });
    bad(ElectionDetailSchema, {
      ...detail,
      includeOptional: Array(65).fill({ contestId: 'president', optionId: 'team-c' }),
    });
  });

  it('TrusteeSlotSchema takes trustee ids that are not tiers', () => {
    ok(TrusteeSlotSchema, { trusteeId: 'team-a-observer', key: null, uploadedAt: null });
    bad(TrusteeSlotSchema, { trusteeId: 'a.b', key: null, uploadedAt: null });
  });

  it('admin request bodies', () => {
    // electionId is required since 4a; includeOptional defaults to [].
    bad(CreateElectionRequestSchema, {});
    const parsed = CreateElectionRequestSchema.parse({ electionId: 'e2e-phase3' });
    assert.deepEqual(parsed, { electionId: 'e2e-phase3', includeOptional: [] });
    ok(CreateElectionRequestSchema, {
      electionId: 'e2e-phase3',
      includeOptional: [{ contestId: 'president', optionId: 'team-c' }],
    });
    bad(CreateElectionRequestSchema, {
      electionId: 'e2e-phase3',
      includeOptional: [
        { contestId: 'president', optionId: 'team-c' },
        { contestId: 'president', optionId: 'team-c' },
      ],
    });
    bad(CreateElectionRequestSchema, {
      electionId: 'e2e-phase3',
      includeOptional: [{ contestId: 'President', optionId: 'team-c' }],
    });
    bad(CreateElectionRequestSchema, { electionId: 'e2e-phase3', includeOptional: null });
    bad(CreateElectionRequestSchema, { electionId: '-bad' });
    // Phase 5a: title and optionLabels are optional free text (labels.ts); other fields refused.
    ok(CreateElectionRequestSchema, { electionId: 'e2e-phase3', title: 'x' });
    bad(CreateElectionRequestSchema, { electionId: 'e2e-phase3', name: 'x' });
    ok(CreateElectionRequestSchema, {
      electionId: 'e2e-phase3',
      includeOptional: [{ contestId: 'president', optionId: 'team-c' }],
      title: '2027 Presidential Election',
      optionLabels: [
        { contestId: 'president', optionId: 'team-a', label: 'Red Team' },
        { contestId: 'president', optionId: 'team-c', label: 'Green Team' },
      ],
    });
    // The same option labelled twice; bounds of the free text.
    bad(CreateElectionRequestSchema, {
      electionId: 'e2e-phase3',
      optionLabels: [
        { contestId: 'president', optionId: 'team-a', label: 'Red' },
        { contestId: 'president', optionId: 'team-a', label: 'Blue' },
      ],
    });
    bad(CreateElectionRequestSchema, { electionId: 'e2e-phase3', title: '' });
    bad(CreateElectionRequestSchema, { electionId: 'e2e-phase3', title: 'x'.repeat(81) });
    bad(CreateElectionRequestSchema, {
      electionId: 'e2e-phase3',
      optionLabels: [{ contestId: 'president', optionId: 'team-a', label: 'x'.repeat(41) }],
    });
    bad(CreateElectionRequestSchema, {
      electionId: 'e2e-phase3',
      optionLabels: [{ contestId: 'president', optionId: 'team-a', label: 'a\u202eb' }],
    });
    ok(FinalizeManifestRequestSchema, { opensAt: T0, closesAt: T1 });
    bad(FinalizeManifestRequestSchema, { opensAt: T1, closesAt: T0 });
    bad(FinalizeManifestRequestSchema, { opensAt: T0, closesAt: T0 });
    bad(FinalizeManifestRequestSchema, { opensAt: T0 });
    bad(FinalizeManifestRequestSchema, { opensAt: T0, closesAt: T1, extra: 1 });
    ok(CloseElectionRequestSchema, { confirm: true });
    bad(CloseElectionRequestSchema, {});
    bad(CloseElectionRequestSchema, { confirm: false });
    bad(CloseElectionRequestSchema, { confirm: 'true' });
  });

  it('TierElectionStatusSchema', () => {
    ok(TierElectionStatusSchema, status);
    ok(TierElectionStatusSchema, {
      tier: 'pine',
      electionId: 'demo-2026',
      state: null,
      manifestHash: null,
      lastRecord: null,
      lastRecordBoardSeq: null,
      updatedAt: null,
    });
    bad(TierElectionStatusSchema, { ...status, lastRecordBoardSeq: 0 });
    bad(TierElectionStatusSchema, { ...status, manifestHash: 'nope' });
    bad(TierElectionStatusSchema, { ...status, extra: 1 });
    bad(TierElectionStatusSchema, { ...status, electionId: 'UPPER' });
  });
});

describe('state_change board body', () => {
  it('carries the federal record it applies', () => {
    ok(BoardBodySchemas.state_change, stateChange);
    assert.equal(validateBoardBody('state_change', stateChange).ok, true);
  });

  it('requires federal, and the record must match electionId, from, to and at', () => {
    const { federal: _omit, ...withoutFederal } = stateChange;
    bad(BoardBodySchemas.state_change, withoutFederal);
    bad(BoardBodySchemas.state_change, { ...stateChange, electionId: 'other-2026' });
    bad(BoardBodySchemas.state_change, { ...stateChange, from: 'DRAFT' });
    bad(BoardBodySchemas.state_change, { ...stateChange, to: 'OPEN' });
    bad(BoardBodySchemas.state_change, { ...stateChange, at: T1 });
    bad(BoardBodySchemas.state_change, {
      ...stateChange,
      federal: { ...signed1, signature: 'x' },
    });
    const r = validateBoardBody('state_change', { ...stateChange, to: 'OPEN' });
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.message, /federal\.record/);
  });
});

describe('TrusteeShareFileSchema', () => {
  it('accepts a share file and rejects anything else', () => {
    ok(TrusteeShareFileSchema, shareFile);
    bad(TrusteeShareFileSchema, { ...shareFile, format: 'vs-tier-key/v1' });
    bad(TrusteeShareFileSchema, { ...shareFile, secretScalar: NON_CANONICAL });
    bad(TrusteeShareFileSchema, { ...shareFile, publicKey: 'short' });
    bad(TrusteeShareFileSchema, { ...shareFile, trusteeId: 'Pine' });
    bad(TrusteeShareFileSchema, { ...shareFile, electionId: '' });
    bad(TrusteeShareFileSchema, { ...shareFile, extra: 1 });
    const { createdAt: _omit, ...withoutCreatedAt } = shareFile;
    bad(TrusteeShareFileSchema, withoutCreatedAt);
  });
});

describe('admin role and purpose', () => {
  it('PrincipalRoleSchema / EnrollmentPurposeSchema accept admin, VIA_FOR_PURPOSE maps it', () => {
    ok(PrincipalRoleSchema, 'admin');
    bad(PrincipalRoleSchema, 'root');
    ok(EnrollmentPurposeSchema, 'admin_bootstrap');
    bad(EnrollmentPurposeSchema, 'root_bootstrap');
    assert.equal(VIA_FOR_PURPOSE.admin_bootstrap, 'bootstrap_code');
    assert.deepEqual(
      Object.keys(VIA_FOR_PURPOSE).sort(),
      [...EnrollmentPurposeSchema.options].sort(),
    );
  });
});
