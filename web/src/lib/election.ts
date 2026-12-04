// Election page logic (Phase 3): trustee .pub.json parsing, datetime-local conversion, the
// browser's own verification of federal's manifest and lifecycle records against the federal key
// pinned in this site's config, and the every-tier comparison rows (19 tiers in the default config,
// grouped Federal, then each state followed by its counties). Trustees are config.trustees, their
// own list (Phase 4a), not the tiers. Pure: no DOM, no Vite, so web/test covers it under plain Node.
import {
  findTier,
  listTiers,
  listTrustees,
  manifestYear,
  optionalOptionRefs,
  TrusteePublicKeySchema,
  type BallotTemplateContest,
  type ElectionDetail,
  type ElectionManifest,
  type ElectionRecord,
  type ElectionState,
  type JurisdictionsConfig,
  type OptionRef,
  type TierElectionStatus,
  type TierKind,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { verifyTrusteePublicKey } from '@vs/crypto/ballot';
import {
  electionRecordHash,
  manifestExpectations,
  verifyElectionRecordChain,
  verifyElectionRecordSignature,
  verifySignedManifest,
  type ManifestCheck,
  type ManifestExpectations,
  type RecordChainCheck,
} from '@vs/crypto/election';
import { describeError } from './messages.js';
import { TierNotDeployedError } from './tiers.js';

// ---- trustee public key files ----

export type TrusteeFileResult =
  | { ok: true; key: TrusteePublicKeyWire }
  | {
      ok: false;
      code: 'not_json' | 'secret_share' | 'invalid' | 'unknown_trustee' | 'invalid_pok';
      message: string;
    };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A secret share file, or anything carrying a secretScalar field (checked at any depth). */
function looksLikeSecretShare(v: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (Array.isArray(v)) return v.some((x) => looksLikeSecretShare(x, depth + 1));
  if (!isRecord(v)) return false;
  if (typeof v.format === 'string' && v.format.startsWith('vs-trustee-share')) return true;
  if (Object.hasOwn(v, 'secretScalar')) return true;
  return Object.values(v).some((x) => looksLikeSecretShare(x, depth + 1));
}

/**
 * Parses an uploaded .pub.json before anything is sent. A secret share file (format
 * 'vs-trustee-share/v1' or any `secretScalar` field) is refused with 'secret_share' and its text is
 * never sent, stored or logged. 'invalid_pok': verifyTrusteePublicKey(electionId, key) is false
 * (e.g. generated for another election).
 */
export function parseTrusteeKeyFile(
  cfg: JurisdictionsConfig,
  electionId: string,
  text: string,
): TrusteeFileResult {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return {
      ok: false,
      code: 'not_json',
      message: 'This file is not JSON. Choose a .pub.json file.',
    };
  }
  if (looksLikeSecretShare(value)) {
    return {
      ok: false,
      code: 'secret_share',
      message:
        'This is a secret key share (.share.json), not a public key. It was not sent anywhere. ' +
        'Keep it offline and choose the matching .pub.json file instead.',
    };
  }
  const parsed = TrusteePublicKeySchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid',
      message:
        'This file is not a trustee public key. Expected exactly { trusteeId, publicKey, pok } ' +
        'as written by npm run trustee:keygen.',
    };
  }
  const key = parsed.data;
  if (!listTrustees(cfg).some((t) => t.id === key.trusteeId)) {
    return {
      ok: false,
      code: 'unknown_trustee',
      message: `"${key.trusteeId}" is not one of the configured trustees.`,
    };
  }
  if (!verifyTrusteePublicKey(electionId, key)) {
    return {
      ok: false,
      code: 'invalid_pok',
      message:
        `The proof of knowledge in this key does not verify for election ${electionId} and ` +
        `trustee ${key.trusteeId}. It may have been generated for another election.`,
    };
  }
  return {
    ok: true,
    key: {
      trusteeId: key.trusteeId,
      publicKey: key.publicKey,
      pok: { a: key.pok.a, z: key.pok.z },
    },
  };
}

// ---- datetime-local inputs ----

const LOCAL_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** 'YYYY-MM-DDTHH:mm' (datetime-local, local time) -> ISO with ms and Z; null if invalid. */
export function localInputToIso(value: string): string | null {
  const m = LOCAL_INPUT_RE.exec(value.trim());
  if (m === null) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x))) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const date = new Date(y, mo - 1, d, h, mi, s, 0);
  // Reject dates that roll over (e.g. 31 February).
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  const time = date.getTime();
  if (Number.isNaN(time)) return null;
  return date.toISOString();
}

const pad = (n: number) => String(n).padStart(2, '0');

/** ISO timestamp -> 'YYYY-MM-DDTHH:mm' in local time ('' if invalid). */
export function isoToLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return (
    `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

// ---- in-browser verification of federal's detail ----

export interface FederalVerification {
  pinnedKey: boolean; // config has a federal public key
  manifest: ManifestCheck | null; // null: not finalized yet
  records: RecordChainCheck; // detail.records sorted by seq, from head null
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Verifies a federal ElectionDetail in the browser against the pinned key (appConfig). Never
 * throws: a ConfigError from manifestExpectations (no pinned key) gives pinnedKey false, manifest
 * null and a refused records check.
 */
export function verifyFederalDetail(
  cfg: JurisdictionsConfig,
  detail: ElectionDetail,
): FederalVerification {
  const federalPublicKey = cfg.federal.publicKey;
  if (federalPublicKey === null) {
    return {
      pinnedKey: false,
      manifest: null,
      records: {
        ok: false,
        index: 0,
        reason: 'bad_signature',
        detail: "no federal public key is pinned in this site's config",
        verified: [],
        head: null,
      },
    };
  }
  try {
    let manifest: ManifestCheck | null = null;
    if (detail.manifest !== null) {
      let expected: ManifestExpectations | null = null;
      try {
        expected = manifestExpectations(cfg, detail.electionId);
      } catch (err) {
        // The federal key is pinned but a tier key is missing from config.
        manifest = { ok: false, reason: 'tier_keys_mismatch', detail: message(err) };
      }
      if (expected !== null) manifest = verifySignedManifest(detail.manifest, expected);
    }
    const records = [...detail.records].sort((a, b) => a.record.seq - b.record.seq);
    return {
      pinnedKey: true,
      manifest,
      records: verifyElectionRecordChain(records, {
        federalPublicKey,
        electionId: detail.electionId,
        head: null,
        manifestHash: manifest?.ok === true ? manifest.manifestHash : null,
      }),
    };
  } catch (err) {
    return {
      pinnedKey: true,
      manifest: null,
      records: {
        ok: false,
        index: 0,
        reason: 'malformed',
        detail: message(err),
        verified: [],
        head: null,
      },
    };
  }
}

/** What a verified manifest says about the election (Phase 5a: its name, year and team names). */
export interface ManifestFacts {
  version: 1 | 2;
  /** The election's name: free text chosen at create (version 2), else the template's title. */
  title: string;
  /** The election's year (eligibility): version 2 says it; version 1 is 2026's. */
  year: number;
  /** The first contest's options in ballot order (untrusted labels: render as text). */
  teams: { optionId: string; label: string }[];
  /** The first contest's title, e.g. "President". */
  headline: string | null;
}

/**
 * The facts of a manifest. Call it only with a manifest that verifySignedManifest accepted: its
 * labels and name then passed the bounds (1 to 40 / 80 characters, no control or bidi characters,
 * unique team names ignoring case) and its contest structure matches the site's config.
 */
export function manifestFacts(manifest: ElectionManifest): ManifestFacts {
  const first = manifest.contests[0];
  return {
    version: manifest.version,
    title: manifest.title,
    year: manifestYear(manifest),
    teams:
      first === undefined
        ? []
        : first.options.map((o) => ({ optionId: o.optionId, label: o.label })),
    headline: first?.title ?? null,
  };
}

/** The facts of the manifest this browser verified, else null. */
export function verifiedManifestFacts(v: FederalVerification): ManifestFacts | null {
  return v.manifest?.ok === true ? manifestFacts(v.manifest.manifest) : null;
}

/** What the browser checked of a version 1 or version 2 manifest, in words. */
export function manifestCheckText(facts: ManifestFacts): string {
  return facts.version === 2
    ? `Version 2: the name and team names were chosen when the election was created. They are ` +
        `signed by federal and checked here for length and forbidden characters (no control or ` +
        `direction-changing characters, no two teams with the same name); the contests, their ` +
        `options and their order must match the site's config. Year ${facts.year}.`
    : `Version 1 (before per-year registration): the title and team names must equal the site's ` +
        `config exactly; it counts as a ${facts.year} election.`;
}

/** One trustee's slot as federal reports it, with its proof of knowledge checked in this browser. */
export interface TrusteeProofRow {
  trusteeId: string;
  name: string;
  uploaded: boolean;
  /** verifyTrusteePublicKey(electionId, key) in this browser; false when not uploaded. */
  proofOk: boolean;
}

/** Every configured trustee's key and whether its proof of knowledge verifies here. */
export function trusteeProofRows(
  cfg: JurisdictionsConfig,
  detail: ElectionDetail,
): TrusteeProofRow[] {
  return listTrustees(cfg).map((t) => {
    const slot = detail.trustees.find((s) => s.trusteeId === t.id);
    const key = slot?.key ?? null;
    let proofOk = false;
    if (key !== null) {
      try {
        proofOk = key.trusteeId === t.id && verifyTrusteePublicKey(detail.electionId, key);
      } catch {
        proofOk = false;
      }
    }
    return { trusteeId: t.id, name: t.name, uploaded: key !== null, proofOk };
  });
}

/** The manifest hash the browser verified itself, or null. */
export function verifiedManifestHash(v: FederalVerification): string | null {
  return v.manifest?.ok === true ? v.manifest.manifestHash : null;
}

/** One row of the lifecycle record table, in the order the browser verified them. */
export interface RecordRow {
  key: string; // unique per row, even when federal serves two records with one seq
  record: ElectionRecord;
  verified: boolean;
}

/**
 * The rows of federal's lifecycle record table. A row is marked verified by identity, never by its
 * seq: row i (detail.records sorted exactly as verifyFederalDetail sorted them) is verified only if
 * the i-th record of the verified chain is this very record (same record hash). A forged or
 * equivocating copy that repeats a verified seq is therefore shown as not verified.
 */
export function recordRows(detail: ElectionDetail, v: FederalVerification): RecordRow[] {
  const verified = v.records.verified;
  return [...detail.records]
    .sort((a, b) => a.record.seq - b.record.seq)
    .map(({ record }, i) => {
      let hash: string | null;
      try {
        hash = electionRecordHash(record);
      } catch {
        hash = null;
      }
      return {
        key: String(i),
        record,
        verified: hash !== null && verified[i]?.recordHash === hash,
      };
    });
}

/**
 * The election's state as this browser verified it (the head of the verified chain), next to the
 * unsigned state federal's answer claims. `agrees` is false when the claim is not what the
 * verified records show; the claim alone must never be shown as verified.
 */
export function federalStateView(
  detail: ElectionDetail,
  v: FederalVerification,
): { verified: ElectionState | null; claimed: ElectionState; agrees: boolean } {
  const verified = v.records.head?.state ?? null;
  return { verified, claimed: detail.state, agrees: verified === detail.state };
}

// ---- creating an election ----

/** The suggested id for a new election: 'election-YYYYMMDD-HHMMSS' in UTC. */
export function suggestElectionId(now: Date): string {
  const iso = now.toISOString(); // 2026-12-01T13:05:09.123Z
  return `election-${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
}

export interface OptionalOptionChoice extends OptionRef {
  key: string; // 'president/team-c'
  label: string; // 'Team C (President)'
}

/** One checkbox per optional template option, template order. */
export function optionalOptionChoices(
  template: readonly BallotTemplateContest[],
): OptionalOptionChoice[] {
  return optionalOptionRefs(template).map((r) => {
    const contest = template.find((c) => c.contestId === r.contestId);
    const option = contest?.options.find((o) => o.optionId === r.optionId);
    return {
      ...r,
      key: `${r.contestId}/${r.optionId}`,
      label: `${option?.label ?? r.optionId} (${contest?.title ?? r.contestId})`,
    };
  });
}

/** "Team C (President)" for each included ref; 'None' when the list is empty. */
export function includedOptionsText(
  template: readonly BallotTemplateContest[],
  refs: readonly OptionRef[],
): string {
  if (refs.length === 0) return 'None';
  const labels = new Map(optionalOptionChoices(template).map((c) => [c.key, c.label]));
  return refs
    .map((r) => labels.get(`${r.contestId}/${r.optionId}`) ?? `${r.contestId}/${r.optionId}`)
    .join(', ');
}

// ---- trustees ----

/** A configured trustee's display name (config.trustees), or the id itself if unknown. */
export function trusteeName(cfg: JurisdictionsConfig, trusteeId: string): string {
  return listTrustees(cfg).find((t) => t.id === trusteeId)?.name ?? trusteeId;
}

// ---- the every-tier table ----

export type TierRowStatus =
  'match' | 'behind' | 'mismatch' | 'not_known' | 'unreachable' | 'not_deployed';

export const TIER_ROW_LABELS: Record<TierRowStatus, string> = {
  match: 'Match',
  behind: 'Catching up',
  mismatch: 'Mismatch',
  not_known: 'Not known yet',
  unreachable: 'Unreachable',
  not_deployed: 'Not deployed',
};

export interface TierRow {
  tierId: string;
  name: string;
  kind: TierKind;
  state: ElectionState | null;
  manifestHash: string | null;
  recordSeq: number | null;
  boardSeq: number | null;
  status: TierRowStatus;
  problem: string | null; // human text for 'mismatch' / 'unreachable'
}

/**
 * One row of the every-tier table. 'mismatch' if the tier's lastRecord fails
 * verifyElectionRecordSignature with the pinned key, or its hash differs from federal's verified
 * record with the same seq, or its manifestHash differs from federal's verified manifest hash.
 * 'behind' if consistent but at a lower seq; 'match' if at federal's last verified seq;
 * 'not_known' if state is null.
 */
export function tierRow(
  cfg: JurisdictionsConfig,
  tierId: string,
  federal: { detail: ElectionDetail; verification: FederalVerification },
  result: { ok: true; status: TierElectionStatus } | { ok: false; error: unknown },
): TierRow {
  const tier = findTier(cfg, tierId);
  const base = {
    tierId,
    name: tier?.name ?? tierId,
    kind: tier?.kind ?? ('county' as TierKind),
  };
  if (!result.ok) {
    const notDeployed = result.error instanceof TierNotDeployedError;
    return {
      ...base,
      state: null,
      manifestHash: null,
      recordSeq: null,
      boardSeq: null,
      status: notDeployed ? 'not_deployed' : 'unreachable',
      problem: notDeployed ? null : describeError(result.error),
    };
  }
  const s = result.status;
  const row = {
    ...base,
    state: s.state,
    manifestHash: s.manifestHash,
    recordSeq: s.lastRecord?.record.seq ?? null,
    boardSeq: s.lastRecordBoardSeq,
  };
  const mismatch = (problem: string): TierRow => ({ ...row, status: 'mismatch', problem });

  if (s.tier !== tierId) return mismatch(`answered as tier "${s.tier}"`);
  if (s.electionId !== federal.detail.electionId) {
    return mismatch(`answered for election "${s.electionId}"`);
  }
  if (s.state === null) {
    if (s.lastRecord !== null || s.manifestHash !== null) {
      return mismatch('reports a record or manifest but no state');
    }
    return { ...row, status: 'not_known', problem: null };
  }
  if (s.lastRecord === null) return mismatch('reports a state without a federal record');

  const pinned = cfg.federal.publicKey;
  if (pinned === null)
    return mismatch("cannot check: no federal key is pinned in this site's config");
  const sig = verifyElectionRecordSignature(s.lastRecord, pinned);
  if (!sig.ok) return mismatch(`its federal record is refused (${sig.reason}): ${sig.detail}`);
  const record = sig.record;
  if (record.electionId !== federal.detail.electionId) {
    return mismatch(`its federal record is for election "${record.electionId}"`);
  }
  if (record.to !== s.state) {
    return mismatch(`reports ${s.state} but its federal record moves to ${record.to}`);
  }

  const fedManifest = verifiedManifestHash(federal.verification);
  if (s.manifestHash !== null && s.manifestHash !== fedManifest) {
    return mismatch(
      fedManifest === null
        ? 'holds a manifest that federal has not verifiably published'
        : "holds a different manifest from federal's",
    );
  }
  if (record.manifestHash !== null && record.manifestHash !== s.manifestHash) {
    return mismatch('its federal record names a different manifest from the one it holds');
  }

  const verified = federal.verification.records.verified;
  const same = verified.find((v) => v.record.seq === record.seq);
  if (same === undefined) {
    return mismatch(`is at record ${record.seq}, which federal's verified records do not include`);
  }
  if (same.recordHash !== sig.recordHash) {
    return mismatch(`its record ${record.seq} differs from federal's`);
  }
  const lastSeq = verified[verified.length - 1]?.record.seq ?? 0;
  const caughtUp = record.seq === lastSeq && s.manifestHash === fedManifest;
  return { ...row, status: caughtUp ? 'match' : 'behind', problem: null };
}

/** First 12 characters of a b64u hash in 3 groups of 4 ('abcd-efgh-ijkl'), '–' for null. */
export function shortHash(hash: string | null): string {
  if (hash === null || hash.length === 0) return '–';
  return (hash.slice(0, 12).match(/.{1,4}/g) ?? []).join('-');
}

/** Human labels for the lifecycle states. */
export const STATE_LABELS: Record<ElectionState, string> = {
  DRAFT: 'Draft',
  KEY_CEREMONY: 'Key ceremony',
  OPEN: 'Open',
  CLOSED: 'Closed',
  TALLYING: 'Tallying',
  CERTIFIED: 'Certified',
};

export interface TierRowGroup {
  id: string; // 'federal' or the state id
  label: string; // "Federal" or the state's name
  rows: TierRow[]; // federal: its row; a state: its own row, then its counties (config order)
}

/**
 * The table's groups: Federal, then each state followed by its counties, in config order. Rows are
 * matched by tier id; a tier without a row is left out.
 */
export function tierRowGroups(cfg: JurisdictionsConfig, rows: readonly TierRow[]): TierRowGroup[] {
  const byId = new Map(rows.map((r) => [r.tierId, r]));
  const pick = (ids: readonly string[]): TierRow[] =>
    ids.flatMap((id) => {
      const r = byId.get(id);
      return r === undefined ? [] : [r];
    });
  const groups: TierRowGroup[] = [
    { id: cfg.federal.id, label: 'Federal', rows: pick([cfg.federal.id]) },
    ...cfg.states.map((s) => ({
      id: s.id,
      label: s.name,
      rows: pick([s.id, ...s.counties.map((c) => c.id)]),
    })),
  ];
  return groups.filter((g) => g.rows.length > 0);
}

/** Each county tier's row status, keyed by county id (the /election map's colours). */
export function countyStatuses(
  cfg: JurisdictionsConfig,
  rows: readonly TierRow[],
): Map<string, TierRowStatus> {
  const counties = new Set(cfg.states.flatMap((s) => s.counties.map((c) => c.id)));
  return new Map(rows.filter((r) => counties.has(r.tierId)).map((r) => [r.tierId, r.status]));
}

/** The order of the statuses in the /election map legend. */
export const TIER_ROW_ORDER: readonly TierRowStatus[] = [
  'match',
  'behind',
  'mismatch',
  'not_known',
  'unreachable',
  'not_deployed',
];
