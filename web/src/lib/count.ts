// The count, checked in this browser (DESIGN 8.6, 12; Phase 5b spec 9.2): federal's record 5
// (CLOSED -> TALLYING) and record 6 (CERTIFIED) from the verified record chain; federal's signed
// count basis (checkCountBasis against the federal key pinned in this site's build, the verified
// manifest and record 5); every trustee's decryption shares (every proof checked here against that
// trustee's key in the manifest and the basis totals); and every tier's per-county results (each
// board entry's signature checked here against that tier's pinned key). Also the trustees' shares
// file of the admin page, checked here before it is sent (a secret key share is refused and never
// leaves the tab). Pure: no DOM, so web/test covers it.
import {
  findTier,
  listCounties,
  listTiers,
  listTrustees,
  TrusteeSharesFileSchema,
  type BasisStatus,
  type CountBasis,
  type CountBasisCounty,
  type CountRefusal,
  type CountView,
  type ElectionManifest,
  type JurisdictionsConfig,
  type ResultBody,
  type TierObservation,
  type TierResults,
  type TrusteeSharesFile,
  type WithheldReason,
} from '@vs/shared';
import {
  basisShareTargets,
  checkCountBasis,
  verifyResultEntry,
  verifyTrusteeShares,
} from '@vs/crypto/election';
import type { FederalVerification } from './election.js';
import { tierNameInText } from './flags.js';
import type { ProgressMark } from './register-flow.js';

// ---- federal's count view: record 5, the basis, the trustees' shares ----

export interface CountVerification {
  record5: { verified: boolean };
  basis:
    | { ok: true; basisHash: string; basis: CountBasis }
    | { ok: false; reason: string; detail: string }
    | null;
  trustees: {
    trusteeId: string;
    name: string;
    status: 'verified' | 'waiting' | 'invalid' | 'not_needed';
    detail: string | null;
  }[];
  refusals: CountRefusal[];
}

/** The verified record of `seq` (5: TALLYING, 6: CERTIFIED), else null. */
export function verifiedRecord(v: FederalVerification | null, seq: number) {
  return v?.records.verified.find((r) => r.record.seq === seq) ?? null;
}

/**
 * Checks federal's count view in this browser. The basis is verified only once the manifest and
 * record 5 are verified (they bind it). `cache` keeps each trustee's share check per
 * `${basisHash}/${trusteeId}/${boardSeq}` (thousands of proofs are not re-checked every poll).
 */
export function verifyCount(
  cfg: JurisdictionsConfig,
  v: FederalVerification,
  view: CountView | null,
  cache?: Map<string, boolean>,
): CountVerification {
  const record5 = verifiedRecord(v, 5);
  const manifest = v.manifest?.ok === true ? v.manifest : null;
  let basis: CountVerification['basis'] = null;
  if (view !== null && view.basis !== null) {
    if (cfg.federal.publicKey === null) {
      basis = {
        ok: false,
        reason: 'no_pinned_key',
        detail: "no federal public key is pinned in this site's build",
      };
    } else if (manifest === null) {
      basis = {
        ok: false,
        reason: 'manifest_not_verified',
        detail: "federal's manifest is not verified in this browser yet",
      };
    } else if (record5 === null) {
      basis = {
        ok: false,
        reason: 'record_not_verified',
        detail: "federal's record 5 (Closed to Tallying) is not verified in this browser yet",
      };
    } else {
      const check = checkCountBasis(view.basis, {
        cfg,
        federalPublicKey: cfg.federal.publicKey,
        electionId: manifest.manifest.electionId,
        manifest: manifest.manifest,
        manifestHash: manifest.manifestHash,
        tallyingRecord: { record: record5.record, recordHash: record5.recordHash },
      });
      if (!check.ok) {
        basis = {
          ok: false,
          reason: check.reason,
          detail: check.countyId === null ? check.detail : `${check.countyId}: ${check.detail}`,
        };
      } else if (view.basisHash !== check.basisHash) {
        basis = {
          ok: false,
          reason: 'hash_mismatch',
          detail: "federal's stated basis hash is not the hash of the basis it signed",
        };
      } else {
        basis = { ok: true, basisHash: check.basisHash, basis: check.basis };
      }
    }
  }

  const trustees = listTrustees(cfg).map((t) => {
    const base = { trusteeId: t.id, name: t.name };
    if (basis === null || !basis.ok || manifest === null) {
      return { ...base, status: 'waiting' as const, detail: 'no verified count basis yet' };
    }
    if (basisShareTargets(basis.basis).length === 0) {
      return {
        ...base,
        status: 'not_needed' as const,
        detail: 'no county has ballots in the count basis',
      };
    }
    const entry = view?.trustees.find((x) => x.trusteeId === t.id);
    if (entry === undefined || entry.shares === null) {
      return { ...base, status: 'waiting' as const, detail: 'not uploaded yet' };
    }
    const key = `${basis.basisHash}/${t.id}/${entry.boardSeq ?? 'none'}`;
    let ok = cache?.get(key);
    let detail: string | null = null;
    if (ok === undefined) {
      const check = verifyTrusteeShares({
        electionId: manifest.manifest.electionId,
        manifest: manifest.manifest,
        basis: basis.basis,
        trusteeId: t.id,
        shares: entry.shares,
      });
      ok = check.ok;
      if (!check.ok) {
        detail =
          check.countyId === null
            ? `${check.reason}: ${check.detail}`
            : `${check.reason}: ${check.countyId}, ${check.contestId ?? '?'}, ${check.optionId ?? '?'}`;
      }
      cache?.set(key, ok);
    }
    return ok
      ? {
          ...base,
          status: 'verified' as const,
          detail: `${entry.shares.length} shares, every proof checked in this browser`,
        }
      : {
          ...base,
          status: 'invalid' as const,
          detail: detail ?? "a share's proof does not verify",
        };
  });

  return {
    record5: { verified: record5 !== null },
    basis,
    trustees,
    refusals: view?.refusals ?? [],
  };
}

// ---- every tier's results ----

export interface TierResultsCheck {
  tierId: string;
  status: 'complete' | 'partial' | 'refused' | 'none' | 'unreachable' | 'invalid';
  verified: Map<string, ResultBody>; // county id -> verified body
  basisStatus: BasisStatus | null;
  reason: string | null;
  published: number;
  expected: number;
  /** The tier's decryption shares: stored (or not needed) of the trustees; null before a basis. */
  shares: { stored: number; total: number } | null;
}

/** The counties in a tier's scope, config order. */
export function tierScope(cfg: JurisdictionsConfig, tierId: string): string[] {
  if (tierId === cfg.federal.id) return listCounties(cfg).map((c) => c.id);
  const state = cfg.states.find((s) => s.id === tierId);
  if (state !== undefined) return state.counties.map((c) => c.id);
  return listCounties(cfg).some((c) => c.id === tierId) ? [tierId] : [];
}

/** Checks one tier's GET /results answer: every entry's signature under the tier's pinned key. */
export function verifyTierResults(
  cfg: JurisdictionsConfig,
  tierId: string,
  basisHash: string,
  answer: TierResults | null,
  electionId: string,
): TierResultsCheck {
  const scope = tierScope(cfg, tierId);
  const base: TierResultsCheck = {
    tierId,
    status: 'unreachable',
    verified: new Map(),
    basisStatus: null,
    reason: null,
    published: 0,
    expected: scope.length,
    shares: null,
  };
  if (answer === null) return base;
  if (answer.tier !== tierId || answer.electionId !== electionId) {
    return { ...base, status: 'invalid', reason: 'wrong_tier_or_election' };
  }
  const shares =
    answer.shares.length === 0
      ? null
      : {
          stored: answer.shares.filter((s) => s.status === 'stored' || s.status === 'not_needed')
            .length,
          total: answer.shares.length,
        };
  const out: TierResultsCheck = {
    ...base,
    basisStatus: answer.basis.status,
    reason: answer.basis.reason,
    shares,
  };
  if (answer.basis.status === 'refused') return { ...out, status: 'refused' };
  if (answer.basis.status === 'none') return { ...out, status: 'none' };
  if (answer.basis.basisHash !== basisHash) {
    return { ...out, status: 'invalid', reason: 'other_basis' };
  }
  const key = findTier(cfg, tierId)?.publicKey ?? null;
  if (key === null) return { ...out, status: 'invalid', reason: 'no_pinned_key' };
  let problem: string | null = null;
  for (const entry of answer.results) {
    const check = verifyResultEntry(entry, {
      tierId,
      tierPublicKey: key,
      electionId,
      basisHash,
      countyIds: scope,
    });
    if (!check.ok) {
      problem ??= check.reason;
      continue;
    }
    if (out.verified.has(check.body.countyId)) {
      problem ??= 'duplicate_county';
      continue;
    }
    out.verified.set(check.body.countyId, check.body);
  }
  out.published = out.verified.size;
  if (problem !== null) return { ...out, status: 'invalid', reason: problem };
  return { ...out, status: out.published >= out.expected ? 'complete' : 'partial' };
}

// ---- the checked-off steps ----

export type CountStepId = 'started' | 'basis' | 'shares' | 'results' | 'certified';

export function countSteps(input: {
  v: FederalVerification | null;
  count: CountVerification | null;
  tiers: readonly TierResultsCheck[];
  /** Every tier of the config (19 by default); defaults to the tiers checked. */
  totalTiers?: number;
}): { id: CountStepId; label: string; detail: string; mark: ProgressMark }[] {
  const { v, count, tiers } = input;
  const totalTiers = Math.max(input.totalTiers ?? 0, tiers.length);
  const started = verifiedRecord(v, 5) !== null || count?.record5.verified === true;
  const certified = verifiedRecord(v, 6) !== null;
  const basis = count?.basis ?? null;
  const outcomes =
    basis !== null && basis.ok
      ? {
          a: basis.basis.counties.filter((c) => c.outcome === 'agreed').length,
          t: basis.basis.counties.filter((c) => c.outcome === 'two_of_three').length,
          w: basis.basis.counties.filter((c) => c.outcome === 'withheld').length,
        }
      : null;
  const trustees = count?.trustees ?? [];
  const allNotNeeded = trustees.length > 0 && trustees.every((t) => t.status === 'not_needed');
  const sharesOk = trustees.filter((t) => t.status === 'verified').length;
  const sharesBad = trustees.some((t) => t.status === 'invalid');
  const refused = count?.refusals.length ?? 0;
  const complete = tiers.filter((t) => t.status === 'complete').length;
  const tiersBad = tiers.filter((t) => t.status === 'invalid' || t.status === 'refused');

  const raw: { id: CountStepId; label: string; detail: string; done: boolean; failed: boolean }[] =
    [
      {
        id: 'started',
        label: 'Count started (record 5)',
        detail:
          "Federal's signed record 5 (Closed to Tallying), verified in this browser. Federal first " +
          "took a fresh look at every county's three databases.",
        done: started,
        failed: false,
      },
      {
        id: 'basis',
        label:
          outcomes === null
            ? 'Count basis (signed by federal, checked here)'
            : `Count basis: ${outcomes.a} agreed, ${outcomes.t} two of three, ${outcomes.w} withheld ` +
              '(signed by federal, checked here)',
        detail:
          basis !== null && !basis.ok
            ? `Refused in this browser (${basis.reason}): ${basis.detail}`
            : 'For every county, what federal saw at the county, its state and itself, and the ' +
              "two-of-three outcome. Checked here: federal's signature, record 5, the manifest, " +
              'the rule, and that the agreed totals hash to the agreed digest.',
        done: basis !== null && basis.ok,
        failed: basis !== null && !basis.ok,
      },
      {
        id: 'shares',
        label: allNotNeeded
          ? "Trustees' decryption shares: not needed (no county has ballots)"
          : `Trustees' decryption shares: ${sharesOk} of ${trustees.length || 4} (every proof ` +
            'checked here)',
        detail:
          'Each trustee decrypts every agreed total with their own key share and a proof; no ' +
          'trustee can decrypt alone, and a false share has no valid proof.' +
          (refused > 0
            ? ` Federal refused ${refused} false upload${refused === 1 ? '' : 's'} (below).`
            : ''),
        done: allNotNeeded || (trustees.length > 0 && sharesOk === trustees.length),
        failed: sharesBad,
      },
      {
        id: 'results',
        label: `Results published: ${complete} of ${totalTiers} (signatures checked here)`,
        detail:
          'Every county, state and federal database checks every share proof itself, decrypts ' +
          'its counties and signs each result; this browser checks each signature against the ' +
          "tier's key built into the site." +
          (tiersBad.length > 0 ? ` ${tiersBad.length} did not verify or refused the basis.` : ''),
        done: totalTiers > 0 && complete === totalTiers,
        failed: tiers.some((t) => t.status === 'invalid'),
      },
      {
        id: 'certified',
        label: 'Certified (record 6)',
        detail:
          "Federal's signed record 6, verified in this browser: every database that agrees with " +
          "the basis published exactly federal's numbers.",
        done: certified,
        failed: false,
      },
    ];
  let currentGiven = false;
  return raw.map((r) => {
    let mark: ProgressMark;
    if (r.failed) mark = 'failed';
    else if (r.done) mark = 'done';
    else if (!currentGiven) {
      mark = 'current';
      currentGiven = true;
    } else mark = 'pending';
    if (r.failed) currentGiven = true;
    return { id: r.id, label: r.label, detail: r.detail, mark };
  });
}

// ---- the basis in words ----

export const WITHHELD_TEXT: Record<WithheldReason, string> = {
  no_majority: 'no two databases agree',
  too_few_observations: 'fewer than two databases could be checked',
  totals_unavailable: 'the agreed totals could not be fetched',
  totals_malformed: "the agreed totals don't fit the ballot",
};

function observationText(o: TierObservation): string {
  switch (o.status) {
    case 'ok':
      return 'its numbers differ';
    case 'unreachable':
      return `it did not answer: ${o.detail ?? 'unreachable'}`;
    case 'not_closed':
      return `it had not closed: ${o.detail ?? 'not closed'}`;
  }
}

const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

const countyLabel = (cfg: JurisdictionsConfig, countyId: string): string =>
  listCounties(cfg).find((c) => c.id === countyId)?.name ?? countyId;

/** "Dallas County: all three databases agree", "...: two of three agree; ...", "...: withheld — ...". */
export function basisCountyText(cfg: JurisdictionsConfig, c: CountBasisCounty): string {
  const name = countyLabel(cfg, c.countyId);
  switch (c.outcome) {
    case 'agreed':
      return `${name}: all three databases agree`;
    case 'two_of_three': {
      const odd = c.observations.find((o) => o.tier === c.oddTier);
      const oddName = c.oddTier === null ? 'one' : `${tierNameInText(cfg, c.oddTier)}'s`;
      // Both ballot counts (review F2): two colluding tiers outvoting an honest third look exactly
      // like a cheating third, so the numbers are shown, never only "differs".
      const detail =
        odd === undefined
          ? ''
          : odd.status === 'ok' && odd.digest !== null && c.agreed !== null
            ? ` (${plural(odd.digest.ballotCount, 'ballot')} there, ${plural(c.agreed.ballotCount, 'ballot')} in the two that agree)`
            : ` (${observationText(odd)})`;
      return `${name}: two of three agree; ${oddName} database is the odd one${detail}`;
    }
    case 'withheld':
      return `${name}: withheld — ${c.reason === null ? 'not counted' : WITHHELD_TEXT[c.reason]}`;
  }
}

// ---- the trustees' shares file (admin page) ----

type SharesFileCode =
  | 'not_json'
  | 'secret_share'
  | 'invalid'
  | 'wrong_election'
  | 'wrong_basis'
  | 'invalid_share'
  | 'shares_incomplete';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A secret key share (format vs-trustee-share/...) or anything carrying a secretScalar. */
function looksLikeSecretShare(v: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (Array.isArray(v)) return v.some((x) => looksLikeSecretShare(x, depth + 1));
  if (!isRecord(v)) return false;
  if (typeof v.format === 'string' && v.format.startsWith('vs-trustee-share/')) return true;
  if (Object.hasOwn(v, 'secretScalar')) return true;
  return Object.values(v).some((x) => looksLikeSecretShare(x, depth + 1));
}

/** Labels for refusal texts: contest id -> title, `${contestId}/${optionId}` -> option label. */
export function manifestLabels(manifest: ElectionManifest): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of manifest.contests) {
    out.set(c.contestId, c.title);
    for (const o of c.options) out.set(`${c.contestId}/${o.optionId}`, o.label);
  }
  return out;
}

/**
 * Checks a .shares.json in this browser before it is sent: not a secret share (refused at once,
 * never sent), the schema, this election, this basis, and every proof (verifyTrusteeShares).
 */
export function parseSharesFile(
  cfg: JurisdictionsConfig,
  text: string,
  ctx: { electionId: string; manifest: ElectionManifest; basis: CountBasis; basisHash: string },
): { ok: true; file: TrusteeSharesFile } | { ok: false; code: SharesFileCode; message: string } {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return {
      ok: false,
      code: 'not_json',
      message: 'This file is not JSON. Choose the .shares.json file trustee:decrypt wrote.',
    };
  }
  if (looksLikeSecretShare(value)) {
    return {
      ok: false,
      code: 'secret_share',
      message:
        'This is a secret key share (.share.json), not decryption shares. It was not sent ' +
        'anywhere. It stays with the trustee: npm run trustee:decrypt reads it and writes the ' +
        '<trustee>.shares.json file to upload here.',
    };
  }
  const parsed = TrusteeSharesFileSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid',
      message:
        "This file is not a trustee's decryption shares (vs-trustee-shares/v1, as written by " +
        'npm run trustee:decrypt).',
    };
  }
  const file = parsed.data;
  if (file.electionId !== ctx.electionId) {
    return {
      ok: false,
      code: 'wrong_election',
      message: `These shares are for election ${file.electionId}, not ${ctx.electionId}.`,
    };
  }
  if (file.basisHash !== ctx.basisHash) {
    return {
      ok: false,
      code: 'wrong_basis',
      message:
        'These shares were made for another count basis than the one federal signed for this ' +
        'election. Run npm run trustee:decrypt again.',
    };
  }
  const check = verifyTrusteeShares({
    electionId: ctx.electionId,
    manifest: ctx.manifest,
    basis: ctx.basis,
    trusteeId: file.trusteeId,
    shares: file.shares,
  });
  if (!check.ok) {
    const where =
      check.countyId === null
        ? ''
        : ` (${countyLabel(cfg, check.countyId)}, ${check.contestId ?? '?'}, ${check.optionId ?? '?'})`;
    switch (check.reason) {
      case 'invalid_share':
        return {
          ok: false,
          code: 'invalid_share',
          message:
            `A share in this file has no valid proof${where}: it would change the count. ` +
            'Checked in this browser; nothing was sent.',
        };
      case 'shares_incomplete':
        return {
          ok: false,
          code: 'shares_incomplete',
          message: `This file does not cover exactly the count basis${where}. Nothing was sent.`,
        };
      case 'unknown_trustee':
      case 'wrong_trustee':
        return {
          ok: false,
          code: 'invalid',
          message: `These shares name a trustee that is not in this election's manifest.`,
        };
    }
  }
  return { ok: true, file };
}

/**
 * "The Team A observer's upload at 12:03 was refused: the share for Dallas County, President, Blue
 * Herons has no valid proof. Nothing of it was stored."
 */
export function refusalText(
  cfg: JurisdictionsConfig,
  r: CountRefusal,
  labels: ReadonlyMap<string, string>,
): string {
  const trustee = listTrustees(cfg).find((t) => t.id === r.trusteeId)?.name ?? r.trusteeId;
  const contest = labels.get(r.contestId) ?? r.contestId;
  const option = labels.get(`${r.contestId}/${r.optionId}`) ?? r.optionId;
  const d = new Date(r.at);
  const time = Number.isNaN(d.getTime())
    ? ''
    : ` at ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return (
    `An upload by the ${trustee} trustee${time} was refused: the share for ` +
    `${countyLabel(cfg, r.countyId)}, ${contest}, ${option} has no valid proof. Nothing of it ` +
    'was stored.'
  );
}

/** The /manage/election "Results" cell. */
export function tierResultsCell(check: TierResultsCheck | null): string {
  if (check === null) return '–';
  switch (check.status) {
    case 'unreachable':
      return 'did not answer';
    case 'none':
      return '–';
    case 'refused':
      return `basis refused (${check.reason ?? 'no reason given'})`;
    case 'invalid':
      return `does not verify (${check.reason ?? 'invalid'})`;
    case 'complete':
      return `${check.published} of ${check.expected} published ✓`;
    case 'partial':
      if (check.shares !== null && check.shares.stored < check.shares.total) {
        return `waiting for shares (${check.shares.stored} of ${check.shares.total})`;
      }
      return `${check.published} of ${check.expected} published`;
  }
}

/** Every tier id in config order (federal, then each state followed by its counties). */
export function resultTiers(cfg: JurisdictionsConfig): string[] {
  return listTiers(cfg).map((t) => t.id);
}
