import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BoardEntryTypeSchema } from '@vs/shared';
import {
  BOARD_ENTRY_TYPES,
  bytesToB64u,
  bytesToHex,
  computeEntryHash,
  ed25519Keygen,
  entryHashPreimage,
  GENESIS_CURSOR,
  GENESIS_HASH,
  hexToBytes,
  isBoardEntryType,
  sha256,
  signEntryHash,
  utf8Encode,
  verifyBoardEntry,
  verifyChainSegment,
  verifyEntrySignature,
  type BoardEntryType,
  type ChainEntry,
} from '../../src/ledger/index.js';

const RFC_SECRET = hexToBytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
const RFC_PUBLIC = hexToBytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');

const ENTRY1_BODY = {
  electionId: 'demo-2026',
  from: null,
  to: 'DRAFT',
  at: '2026-12-01T00:00:00.000Z',
};
const ENTRY1_HASH = '0dd0e26ffa69bdfc357b7f1315fcc76bc680130bb6474b7b28c6dde6e33bf499';

describe('entry hash vectors', () => {
  test('entry 1 preimage, hash and signature', () => {
    const input = {
      prevHash: GENESIS_HASH,
      seq: 1,
      entryType: 'state_change' as const,
      body: ENTRY1_BODY,
    };
    assert.equal(
      bytesToHex(entryHashPreimage(input)),
      '0000000b76732f626f6172642f7631000000000000000000000000000000000000000000000000000000000000000000000000000000010000000c73746174655f6368616e6765000000537b226174223a22323032362d31322d30315430303a30303a30302e3030305a222c22656c656374696f6e4964223a2264656d6f2d32303236222c2266726f6d223a6e756c6c2c22746f223a224452414654227d',
    );
    const hash = computeEntryHash(input);
    assert.equal(bytesToHex(hash), ENTRY1_HASH);
    const sig = signEntryHash(hash, RFC_SECRET);
    assert.equal(
      bytesToB64u(sig),
      'zAENnm4NEHh27fqlEaQNhzpGIGBf5KxYM7wPUjGQeaY6yd2TshJN5yZxwq4JI1096zb6uN9DdtaE1b2OPBd_Cw',
    );
    assert.equal(verifyEntrySignature(hash, sig, RFC_PUBLIC), true);
  });

  test('entry 2 hash', () => {
    const tc = bytesToB64u(sha256(utf8Encode('tc-1')));
    assert.equal(tc, 'rzENlPmitl3p6VBlQUgctT_J48eUay9LG3ud9jDdjVw');
    const hash = computeEntryHash({
      prevHash: hexToBytes(ENTRY1_HASH),
      seq: 2,
      entryType: 'alert',
      body: {
        kind: 'extra_ballot',
        electionId: 'demo-2026',
        countyId: 'pine',
        observer: 'pine',
        peer: 'aurora',
        alias: 'AAECAwQFBgcICQoLDA0ODw',
        seq: 1,
        tc,
        detectedAt: '2026-12-01T00:00:40.000Z',
      },
    });
    assert.equal(
      bytesToHex(hash),
      '4651618a4e4fc28195f1687e1fcd5fc00d37ce968238c85f3ac30537969b050e',
    );
  });

  test('entry types match the shared schema', () => {
    assert.deepEqual([...BOARD_ENTRY_TYPES], BoardEntryTypeSchema.options);
    assert.equal(BOARD_ENTRY_TYPES.length, 13);
    assert.equal(BOARD_ENTRY_TYPES[10], 'alias_links_deleted');
    assert.equal(BOARD_ENTRY_TYPES[11], 'demo_year'); // Phase 5a
    assert.equal(BOARD_ENTRY_TYPES[12], 'count_basis'); // Phase 5b
    assert.equal(isBoardEntryType('demo_year'), true);
    assert.equal(isBoardEntryType('count_basis'), true);
    assert.equal(isBoardEntryType('ballot_cast'), true);
    assert.equal(isBoardEntryType('alias_links_deleted'), true);
    assert.equal(isBoardEntryType('ballot'), false);
  });
});

describe('verifyBoardEntry (one served entry, b64u fields)', () => {
  const key = ed25519Keygen();
  const publicKey = bytesToB64u(key.publicKey);
  const entry = (entryType: string, body: unknown, seq = 7) => {
    const prevHash = sha256(utf8Encode('previous entry'));
    const entryHash = computeEntryHash({
      prevHash,
      seq,
      entryType: entryType as BoardEntryType,
      body,
    });
    return {
      seq,
      prevHash: bytesToB64u(prevHash),
      entryType,
      body,
      entryHash: bytesToB64u(entryHash),
      sig: bytesToB64u(signEntryHash(entryHash, key.secretKey)),
    };
  };
  const body = { electionId: 'demo-2026', countyId: 'pine', status: 'counted' };

  test('ok', () => {
    assert.equal(verifyBoardEntry(entry('result', body), publicKey), true);
  });

  test('tampered body, seq, prevHash or type -> false', () => {
    const e = entry('result', body);
    assert.equal(
      verifyBoardEntry({ ...e, body: { ...body, status: 'disputed' } }, publicKey),
      false,
    );
    assert.equal(verifyBoardEntry({ ...e, seq: 8 }, publicKey), false);
    assert.equal(verifyBoardEntry({ ...e, prevHash: bytesToB64u(GENESIS_HASH) }, publicKey), false);
    assert.equal(verifyBoardEntry({ ...e, entryType: 'decryption_share' }, publicKey), false);
  });

  test('another key, a bad signature or a bad encoding -> false', () => {
    const e = entry('result', body);
    assert.equal(verifyBoardEntry(e, bytesToB64u(ed25519Keygen().publicKey)), false);
    assert.equal(verifyBoardEntry({ ...e, sig: 'A'.repeat(86) }, publicKey), false);
    assert.equal(verifyBoardEntry({ ...e, sig: 'not base64url!' }, publicKey), false);
    assert.equal(verifyBoardEntry(e, 'short'), false);
  });

  test('unknown entry type or a non-canonical body -> false, never throws', () => {
    const e = entry('result', body);
    assert.equal(verifyBoardEntry({ ...e, entryType: 'ballot' }, publicKey), false);
    assert.equal(verifyBoardEntry({ ...e, body: { x: 1.5 } }, publicKey), false);
    assert.equal(
      verifyBoardEntry(null as unknown as Parameters<typeof verifyBoardEntry>[0], publicKey),
      false,
    );
  });
});

describe('verifyChainSegment', () => {
  const key = ed25519Keygen();
  const types: BoardEntryType[] = [
    'state_change',
    'ballot_cast',
    'ballot_cast',
    'alert',
    'state_change',
  ];

  function buildChain(): ChainEntry[] {
    const entries: ChainEntry[] = [];
    let prevHash = GENESIS_HASH;
    types.forEach((entryType, i) => {
      const seq = i + 1;
      const body = { n: seq, note: `entry ${seq}` };
      const entryHash = computeEntryHash({ prevHash, seq, entryType, body });
      entries.push({
        seq,
        prevHash,
        entryType,
        body,
        entryHash,
        sig: signEntryHash(entryHash, key.secretKey),
      });
      prevHash = entryHash;
    });
    return entries;
  }

  // Re-hash and re-sign entries from `from` on so only the intended defect remains.
  function reseal(entries: ChainEntry[], from: number): void {
    for (let i = from; i < entries.length; i++) {
      const e = entries[i] as ChainEntry;
      if (i > 0) e.prevHash = (entries[i - 1] as ChainEntry).entryHash;
      e.entryHash = computeEntryHash({
        prevHash: e.prevHash,
        seq: e.seq,
        entryType: e.entryType as BoardEntryType,
        body: e.body,
      });
      e.sig = signEntryHash(e.entryHash, key.secretKey);
    }
  }

  function problemOf(entries: ChainEntry[]) {
    const result = verifyChainSegment(entries, key.publicKey, GENESIS_CURSOR);
    assert.equal(result.ok, false);
    return result.ok ? undefined : result.problem;
  }

  test('a valid 5-entry chain verifies, also in two segments', () => {
    const entries = buildChain();
    const all = verifyChainSegment(entries, key.publicKey, GENESIS_CURSOR);
    assert.ok(all.ok);
    assert.equal(all.cursor.seq, 5);
    assert.deepEqual(all.cursor.hash, entries[4]?.entryHash);
    const first = verifyChainSegment(entries.slice(0, 2), key.publicKey, GENESIS_CURSOR);
    assert.ok(first.ok);
    const rest = verifyChainSegment(entries.slice(2), key.publicKey, first.cursor);
    assert.ok(rest.ok);
    assert.equal(rest.cursor.seq, 5);
    assert.deepEqual(verifyChainSegment([], key.publicKey, GENESIS_CURSOR), {
      ok: true,
      cursor: GENESIS_CURSOR,
    });
  });

  test('changed body -> entry_hash_mismatch', () => {
    const entries = buildChain();
    (entries[2] as ChainEntry).body = { n: 3, note: 'tampered' };
    assert.deepEqual(
      [problemOf(entries)?.seq, problemOf(entries)?.kind],
      [3, 'entry_hash_mismatch'],
    );
  });

  test('changed prevHash -> prev_hash_mismatch', () => {
    const entries = buildChain();
    (entries[3] as ChainEntry).prevHash = new Uint8Array(32).fill(7);
    const p = problemOf(entries);
    assert.deepEqual([p?.seq, p?.kind], [4, 'prev_hash_mismatch']);
  });

  test('skipped seq -> seq_gap', () => {
    const entries = buildChain();
    entries.splice(1, 1);
    const p = problemOf(entries);
    assert.deepEqual([p?.seq, p?.kind], [3, 'seq_gap']);
  });

  test('signature from another key -> bad_signature', () => {
    const entries = buildChain();
    const other = ed25519Keygen();
    const e = entries[1] as ChainEntry;
    e.sig = signEntryHash(e.entryHash, other.secretKey);
    const p = problemOf(entries);
    assert.deepEqual([p?.seq, p?.kind], [2, 'bad_signature']);
  });

  test('unknown entry type -> unknown_entry_type', () => {
    const entries = buildChain();
    (entries[4] as ChainEntry).entryType = 'ballot';
    const p = problemOf(entries);
    assert.deepEqual([p?.seq, p?.kind], [5, 'unknown_entry_type']);
  });

  test('float in body -> non_canonical_body', () => {
    const entries = buildChain();
    (entries[3] as ChainEntry).body = { n: 4.5 };
    const p = problemOf(entries);
    assert.deepEqual([p?.seq, p?.kind], [4, 'non_canonical_body']);
  });

  test('a resealed edit by someone without the key is still caught', () => {
    const entries = buildChain();
    (entries[1] as ChainEntry).body = { n: 2, note: 'rewritten' };
    reseal(entries, 1);
    const other = ed25519Keygen();
    for (let i = 1; i < entries.length; i++) {
      const e = entries[i] as ChainEntry;
      e.sig = signEntryHash(e.entryHash, other.secretKey);
    }
    const p = problemOf(entries);
    assert.deepEqual([p?.seq, p?.kind], [2, 'bad_signature']);
  });
});
