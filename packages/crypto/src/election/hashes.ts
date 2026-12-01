// Election hashes (DESIGN 9): the manifest hash that OPEN and later lifecycle records carry, and the
// record hash that chains each lifecycle record to the one before it.
import type { ElectionManifest, ElectionRecord } from '@vs/shared';
import { bytesToB64u, canonicalizeToBytes, concatBytes, lpUtf8, sha256 } from '../ledger/index.js';

export const ELECTION_HASH_TAGS = {
  manifest: 'vs/manifest-hash/v1',
  record: 'vs/election-record/v1',
} as const;

function taggedHash(tag: string, value: unknown): string {
  return bytesToB64u(sha256(concatBytes(lpUtf8(tag), canonicalizeToBytes(value))));
}

/** b64u(SHA-256(lpUtf8('vs/manifest-hash/v1') || JCS(manifest))): 43 chars. */
export function manifestHash(manifest: ElectionManifest): string {
  return taggedHash(ELECTION_HASH_TAGS.manifest, manifest);
}

/** b64u(SHA-256(lpUtf8('vs/election-record/v1') || JCS(record))). */
export function electionRecordHash(record: ElectionRecord): string {
  return taggedHash(ELECTION_HASH_TAGS.record, record);
}
