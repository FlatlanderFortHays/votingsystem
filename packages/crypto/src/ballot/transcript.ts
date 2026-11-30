// Fiat–Shamir transcripts (DESIGN 8.1). Every challenge covers the domain, the proof tag, the
// election, the joint key, the context ids, the full statement and the commitments, all
// length-prefixed: leaving the statement out is the "weak Fiat–Shamir" flaw that broke Helios [R7].
import { bytesToNumberLE } from '@noble/curves/utils.js';
import { concatBytes, lpUtf8, sha512, u32be } from '../ledger/index.js';
import { GROUP_ORDER, pointToBytes, type RistrettoPoint, type Scalar } from './group.js';

export type ProofTag = 'vs/pok/v1' | 'vs/01/v1' | 'vs/sum/v1' | 'vs/dec/v1';

const FS_DOMAIN = 'vs/fs/v1';
const PROOF_TAGS: readonly ProofTag[] = ['vs/pok/v1', 'vs/01/v1', 'vs/sum/v1', 'vs/dec/v1'];

export interface TranscriptInput {
  tag: ProofTag;
  electionId: string;
  // IDENTITY_POINT for vs/pok/v1: the joint key does not exist during the key ceremony.
  jointKey: RistrettoPoint;
  context: readonly string[];
  statement: readonly RistrettoPoint[];
  commitments: readonly RistrettoPoint[];
}

// UTF-8 encoding maps lone surrogates to U+FFFD, so two different strings could hash alike.
function lpWellFormed(s: string): Uint8Array {
  if (typeof s !== 'string' || !s.isWellFormed()) {
    throw new RangeError('transcript string is not well-formed UTF-16');
  }
  return lpUtf8(s);
}

export function transcriptBytes(input: TranscriptInput): Uint8Array {
  if (!PROOF_TAGS.includes(input.tag)) throw new RangeError(`unknown proof tag ${input.tag}`);
  const parts: Uint8Array[] = [
    lpWellFormed(FS_DOMAIN),
    lpWellFormed(input.tag),
    lpWellFormed(input.electionId),
    pointToBytes(input.jointKey),
    u32be(input.context.length),
  ];
  for (const c of input.context) parts.push(lpWellFormed(c));
  parts.push(u32be(input.statement.length));
  for (const p of input.statement) parts.push(pointToBytes(p));
  parts.push(u32be(input.commitments.length));
  for (const p of input.commitments) parts.push(pointToBytes(p));
  return concatBytes(...parts);
}

export function fiatShamirChallenge(input: TranscriptInput): Scalar {
  return bytesToNumberLE(sha512(transcriptBytes(input))) % GROUP_ORDER;
}
