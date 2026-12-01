import {
  bytesToB64u,
  ed25519Keygen,
  hexToBytes,
  sha256,
  u32be,
  utf8Encode,
  concatBytes,
} from '@vs/crypto/ledger';
import { parseJurisdictionsConfig, type JurisdictionsConfig, type TierKind } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { identityFromSecretKey, type TierIdentity } from '../../src/index.js';

// RFC 8032 section 7.1 test 1.
export const RFC_SECRET = hexToBytes(
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
);
export const RFC_PUBLIC_B64U = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';

export const ELECTION = 'demo-2026';

export function randomIdentity(tierId: string, kind: TierKind): TierIdentity {
  return identityFromSecretKey(tierId, kind, ed25519Keygen().secretKey);
}

// tcN(n) = sha256(utf8('tc-' + n)), as in the ledger vectors.
export function tcN(n: number | string): Uint8Array {
  return sha256(utf8Encode(`tc-${n}`));
}

// A valid 16-byte alias, distinct per n.
export function aliasN(n: number): string {
  return bytesToB64u(sha256(concatBytes(utf8Encode('alias'), u32be(n))).slice(0, 16));
}

export function bytes32(label: string): Uint8Array {
  return sha256(utf8Encode(label));
}

export function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

export function repoConfig(): JurisdictionsConfig {
  return loadJurisdictionsConfig(TEST_CONFIG_PATH);
}

// The repo config cut down to federal + aurora + pine, so a test can run all three tiers that hold
// pine without any other county's peers.
export function pineOnlyConfig(): JurisdictionsConfig {
  const cfg = structuredClone(repoConfig());
  const aurora = cfg.states.find((s) => s.id === 'aurora');
  if (!aurora) throw new Error('repo config has no aurora');
  aurora.counties = aurora.counties.filter((c) => c.id === 'pine');
  cfg.states = [aurora];
  const keep = new Set(['federal', 'aurora', 'pine']);
  cfg.ballotTemplate.contests = cfg.ballotTemplate.contests.filter((c) => keep.has(c.jurisdiction));
  cfg.trustees = cfg.trustees.filter((t) => keep.has(t.id));
  return parseJurisdictionsConfig(cfg);
}

// A copy of a config with the given tiers' public keys replaced.
export function withPublicKeys(
  cfg: JurisdictionsConfig,
  keys: Readonly<Record<string, string | null>>,
): JurisdictionsConfig {
  const copy = structuredClone(cfg);
  const set = (t: { id: string; publicKey: string | null }): void => {
    if (t.id in keys) t.publicKey = keys[t.id] ?? null;
  };
  set(copy.federal);
  for (const s of copy.states) {
    set(s);
    for (const c of s.counties) set(c);
  }
  return parseJurisdictionsConfig(copy);
}
