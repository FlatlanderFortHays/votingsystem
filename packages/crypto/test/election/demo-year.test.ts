// Phase 5a: federal's signed "Start next year" records: sign and verify under the pinned federal
// key, the record hash, domain separation from manifests and lifecycle records (both ways), the
// forward-only and 5-years-ahead verdict, and the reading of a tier's list of records.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { DEMO_YEAR_RECORD_FORMAT, type DemoYearRecord } from '@vs/shared';
import {
  buildDemoYearRecord,
  buildElectionRecord,
  DEMO_YEAR_HASH_TAG,
  demoYearRecordHash,
  demoYearVerdict,
  evaluateDemoYearRecords,
  signDemoYearRecord,
  signElectionRecord,
  signerFromSecretKey,
  verifyDemoYearRecord,
  verifyManifestSignature,
} from '../../src/election/index.js';
import {
  b64uToBytes,
  bytesToB64u,
  canonicalize,
  canonicalizeToBytes,
  ed25519Keygen,
  SIG_TAGS,
  verifyTagged,
} from '../../src/ledger/index.js';

const federalKeys = ed25519Keygen();
const otherKeys = ed25519Keygen();
const federal = signerFromSecretKey(federalKeys.secretKey);
const other = signerFromSecretKey(otherKeys.secretKey);
const FEDERAL_KEY = bytesToB64u(federalKeys.publicKey);
const AT = '2026-12-03T12:00:00.000Z';
const NOW = new Date(AT);

const record2027 = buildDemoYearRecord({ year: 2027, at: AT });
const signed2027 = signDemoYearRecord(record2027, federal);
const signed = (year: number, signer = federal) =>
  signDemoYearRecord(buildDemoYearRecord({ year, at: AT }), signer);

describe('build, sign, verify', () => {
  it('builds a schema-valid record and refuses a bad one', () => {
    assert.deepEqual(record2027, { format: DEMO_YEAR_RECORD_FORMAT, year: 2027, at: AT });
    assert.throws(() => buildDemoYearRecord({ year: 1999, at: AT }));
    assert.throws(() => buildDemoYearRecord({ year: 2027, at: 'now' }));
  });

  it('verifies under the pinned federal key with its hash', () => {
    const check = verifyDemoYearRecord(signed2027, FEDERAL_KEY);
    assert.equal(check.ok, true);
    if (check.ok) {
      assert.deepEqual(check.record, record2027);
      assert.equal(check.recordHash, demoYearRecordHash(record2027));
    }
    // Exactly Ed25519 over lpUtf8('vs/sig/demo-year/v1') || JCS(record).
    assert.equal(SIG_TAGS.demoYear, 'vs/sig/demo-year/v1');
    assert.equal(
      verifyTagged(
        'vs/sig/demo-year/v1',
        canonicalizeToBytes(record2027),
        b64uToBytes(signed2027.signature, 64),
        federalKeys.publicKey,
      ),
      true,
    );
  });

  it('refuses another key, a change after signing and junk, without throwing', () => {
    const reason = (value: unknown, key = FEDERAL_KEY): string => {
      const c = verifyDemoYearRecord(value, key);
      return c.ok ? 'ok' : c.reason;
    };
    assert.equal(reason(signed(2027, other)), 'bad_signature');
    assert.equal(reason({ ...signed2027, record: { ...record2027, year: 2028 } }), 'bad_signature');
    assert.equal(reason(signed2027, 'not-a-key'), 'bad_signature');
    assert.equal(reason({ record: record2027 }), 'malformed');
    assert.equal(reason({ ...signed2027, extra: 1 }), 'malformed');
    assert.equal(reason(null), 'malformed');
    assert.equal(reason('x'), 'malformed');
  });

  it('the record hash: SHA-256(lp(tag) || JCS(record)), independently computed', () => {
    assert.equal(DEMO_YEAR_HASH_TAG, 'vs/demo-year-record/v1');
    const tag = Buffer.from(DEMO_YEAR_HASH_TAG, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(tag.length);
    const independent = createHash('sha256')
      .update(Buffer.concat([len, tag, Buffer.from(canonicalize(record2027), 'utf8')]))
      .digest('base64url');
    assert.equal(demoYearRecordHash(record2027), independent);
    assert.notEqual(demoYearRecordHash(record2027), demoYearRecordHash(signed(2028).record));
  });
});

describe('domain separation', () => {
  it('a year record signature never verifies as a manifest or a lifecycle record', () => {
    const payload = canonicalizeToBytes(record2027);
    const sig = b64uToBytes(signed2027.signature, 64);
    assert.equal(verifyTagged(SIG_TAGS.manifest, payload, sig, federalKeys.publicKey), false);
    assert.equal(verifyTagged(SIG_TAGS.electionState, payload, sig, federalKeys.publicKey), false);
    // As a "manifest" it is not even shaped like one.
    assert.equal(
      verifyManifestSignature(
        { manifest: record2027, signature: signed2027.signature },
        FEDERAL_KEY,
      ).ok,
      false,
    );
  });

  it('a lifecycle record or manifest signature never verifies as a year record', () => {
    const lifecycle = signElectionRecord(
      buildElectionRecord({ electionId: 'e-1', prev: null, at: AT, manifestHash: null }),
      federal,
    );
    // The same signature over the year record's bytes under the other tags: refused.
    const forged = {
      record: record2027,
      signature: bytesToB64u(federal.sign(SIG_TAGS.manifest, canonicalizeToBytes(record2027))),
    };
    assert.equal(verifyDemoYearRecord(forged, FEDERAL_KEY).ok, false);
    const forged2 = {
      record: record2027,
      signature: bytesToB64u(federal.sign(SIG_TAGS.electionState, canonicalizeToBytes(record2027))),
    };
    assert.equal(verifyDemoYearRecord(forged2, FEDERAL_KEY).ok, false);
    assert.equal(
      verifyDemoYearRecord({ record: record2027, signature: lifecycle.signature }, FEDERAL_KEY).ok,
      false,
    );
  });
});

describe('demoYearVerdict', () => {
  it('forward only, then at most five years past the calendar year', () => {
    assert.equal(demoYearVerdict(2027, { newestYear: null, at: NOW }), 'ok');
    assert.equal(demoYearVerdict(2027, { newestYear: 2026, at: NOW }), 'ok');
    assert.equal(demoYearVerdict(2027, { newestYear: 2027, at: NOW }), 'not_forward');
    assert.equal(demoYearVerdict(2026, { newestYear: 2027, at: NOW }), 'not_forward');
    assert.equal(demoYearVerdict(2031, { newestYear: null, at: NOW }), 'ok');
    assert.equal(demoYearVerdict(2032, { newestYear: null, at: NOW }), 'too_far_ahead');
    // Order: not_forward first.
    assert.equal(demoYearVerdict(2040, { newestYear: 2040, at: NOW }), 'not_forward');
    // The cap follows the Chicago calendar year.
    assert.equal(
      demoYearVerdict(2032, { newestYear: null, at: new Date('2027-01-01T06:00:00.000Z') }),
      'ok',
    );
  });
});

describe('evaluateDemoYearRecords', () => {
  it('accepts an ascending list', () => {
    const e = evaluateDemoYearRecords([signed(2027), signed(2028)], FEDERAL_KEY, NOW);
    assert.equal(e.newestYear, 2028);
    assert.deepEqual(
      e.accepted.map((a) => a.record.year),
      [2027, 2028],
    );
    assert.deepEqual(e.refused, []);
  });

  it('refuses forged, equal, lower, out-of-order and too-far records, and keeps going', () => {
    const tampered = { ...signed(2029), record: { ...signed(2029).record, year: 2030 } };
    const e = evaluateDemoYearRecords(
      [
        signed(2027, other), // forged: another key
        signed(2028),
        signed(2028), // equal (a replay)
        signed(2027), // lower: out of order
        tampered,
        signed(2040), // too far ahead
        { junk: true },
        signed(2030),
      ],
      FEDERAL_KEY,
      NOW,
    );
    assert.equal(e.newestYear, 2030);
    assert.deepEqual(
      e.accepted.map((a) => a.record.year),
      [2028, 2030],
    );
    assert.deepEqual(
      e.refused.map((r) => [r.index, r.year, r.reason]),
      [
        [0, 2027, 'bad_signature'],
        [2, 2028, 'not_forward'],
        [3, 2027, 'not_forward'],
        [4, 2030, 'bad_signature'],
        [5, 2040, 'too_far_ahead'],
        [6, null, 'malformed'],
      ],
    );
  });

  it('starts after a given year; nothing accepted keeps it', () => {
    const e = evaluateDemoYearRecords([signed(2027)], FEDERAL_KEY, NOW, 2027);
    assert.equal(e.newestYear, 2027);
    assert.deepEqual(e.accepted, []);
    assert.equal(e.refused[0]?.reason, 'not_forward');
    assert.deepEqual(evaluateDemoYearRecords([], FEDERAL_KEY, NOW), {
      newestYear: null,
      accepted: [],
      refused: [],
    });
  });

  it('never throws, even with a junk key', () => {
    const e = evaluateDemoYearRecords([signed(2027), null, 5], 'junk', NOW);
    assert.equal(e.accepted.length, 0);
    assert.equal(e.refused.length, 3);
  });

  it('the record type stays the shared one', () => {
    const r: DemoYearRecord = record2027;
    assert.equal(r.format, 'vs-demo-year/v1');
  });
});
