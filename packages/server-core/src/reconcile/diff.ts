// Pairwise diff of two tiers' ballot lists for one (election, county), keyed by (alias, seq).
import { b64uToBytes, compareBytes, utf8Encode } from '@vs/crypto/ledger';
import type { BallotRefWire } from '@vs/shared';

export type DiffItem =
  | { kind: 'missing_ballot'; alias: string; seq: number; tc: string } // peer has it, we do not
  | { kind: 'extra_ballot'; alias: string; seq: number; tc: string } // we have it, peer does not
  | { kind: 'conflicting_ballot'; alias: string; seq: number; tcHere: string; tcPeer: string };

// Byte-wise comparison of the base64url text is not needed: tc strings are canonical, so string
// equality is byte equality. Decoding here only rejects malformed input early.
function assertTc(tc: string): void {
  b64uToBytes(tc, 32);
}

export function diffBallotRefs(
  here: readonly BallotRefWire[],
  peer: readonly BallotRefWire[],
): DiffItem[] {
  const key = (r: BallotRefWire): string => `${r.alias}|${r.seq}`;
  const peerMap = new Map<string, BallotRefWire>();
  for (const r of peer) {
    assertTc(r.tc);
    peerMap.set(key(r), r);
  }
  const hereKeys = new Set<string>();
  const items: DiffItem[] = [];
  for (const r of here) {
    assertTc(r.tc);
    const k = key(r);
    hereKeys.add(k);
    const p = peerMap.get(k);
    if (p === undefined) {
      items.push({ kind: 'extra_ballot', alias: r.alias, seq: r.seq, tc: r.tc });
    } else if (p.tc !== r.tc) {
      items.push({
        kind: 'conflicting_ballot',
        alias: r.alias,
        seq: r.seq,
        tcHere: r.tc,
        tcPeer: p.tc,
      });
    }
  }
  for (const [k, p] of peerMap) {
    if (!hereKeys.has(k))
      items.push({ kind: 'missing_ballot', alias: p.alias, seq: p.seq, tc: p.tc });
  }
  // Sorted in TypeScript by alias bytes, then seq (never by a database collation).
  return items.sort(
    (a, b) => compareBytes(utf8Encode(a.alias), utf8Encode(b.alias)) || a.seq - b.seq,
  );
}
