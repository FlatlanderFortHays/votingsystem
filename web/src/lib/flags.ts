// The cheating flags (DESIGN 11.4; Phase 5b spec 9.2, deviations D9, D10), computed in this browser
// from public data only, so anyone can recompute them:
//   flag 1 "more votes than registered": at any tier, the county's ballot count (GET /counts) or
//     its roster's voting aliases (GET /reconcile/summary) exceed the voters the state's registry
//     counts for the election's year (THREAT_MODEL S14, S23);
//   flag 2 "the databases don't match": the county's three reconcile snapshots (county, state,
//     federal) are not all equal; the two-of-three rule names the odd tier (S01-S03).
// The evidence for flag 2 is the three tiers' reconciler alerts for the county (GET /alerts), in
// plain words. While voting is open a ballot can be in flight between the three databases, so flag 2
// gets the reconciler's grace (applyFlag2Grace): it is raised only once a reconciler alert backs it
// or the same mismatch has lasted FLAG2_GRACE_MS (review F1); until then a neutral line says the
// databases differ right now. Only counts, ids and tier names: never an alias, a tracking code or a choice.
// Pure: no DOM, so web/test covers it.
import {
  decideCountyOutcome,
  listCounties,
  TIER_ROLES,
  type AlertRecord,
  type CountyDecision,
  type JurisdictionsConfig,
  type ReconcileSummary,
  type TierCounts,
  type TierObservation,
  type TierRole,
} from '@vs/shared';
import type { MapColumn } from './map.js';

export interface TierNumbers {
  ballots: number | null;
  rosterAliases: number | null;
}

export interface CountyFlags {
  countyId: string;
  registered: number | null; // the state's registry count for the election's year
  numbers: Record<TierRole, TierNumbers>;
  flag1: { flagged: boolean; reasons: string[] }; // more votes (or roster aliases) than registered
  flag2: {
    flagged: boolean;
    decision: CountyDecision | null;
    reason: string | null;
    unchecked: string | null;
    /** While voting is open: the snapshots differ, but not yet for long enough (and with no
     *  reconciler alert) to call it cheating; the neutral text shown instead (applyFlag2Grace). */
    pending?: string | null;
  };
  flagged: boolean; // flag1 || flag2
}

/** While voting is open, a mismatch with no alert behind it must last this long to be a flag: the
 *  reconciler's 30 s grace for ballots in flight plus one 10 s poll (DESIGN 11.2). */
export const FLAG2_GRACE_MS = 40_000;

export const pendingText = (recheckSeconds: number): string =>
  `The databases differ right now (ballots may be in flight between them); checked again in ${recheckSeconds} s.`;

/** What one county's mismatch looks like (the outcome and the odd tier); null when they match. */
export function mismatchSignature(f: CountyFlags): string | null {
  if (!f.flag2.flagged || f.flag2.decision === null) return null;
  return `${f.flag2.decision.outcome}:${f.flag2.decision.oddTier ?? '-'}`;
}

/** Alert kinds that show a real difference (an unreachable peer alone is not one). */
const MISMATCH_ALERT_KINDS: ReadonlySet<string> = new Set([
  'missing_ballot',
  'extra_ballot',
  'conflicting_ballot',
  'totals_mismatch',
  'stored_ballot_invalid',
  'snapshot_mismatch',
  'diff_overflow',
  'equivocation',
  'confirmation_mismatch',
]);

/** Does any of the three tiers' alerts record a difference for this county? */
export function hasMismatchAlert(
  countyId: string,
  alerts: Readonly<Record<TierRole, AlertRecord[] | null>> | undefined,
): boolean {
  if (alerts === undefined) return false;
  return TIER_ROLES.some((role) =>
    (alerts[role] ?? []).some(
      (a) => a.body.countyId === countyId && MISMATCH_ALERT_KINDS.has(a.body.kind),
    ),
  );
}

export interface MismatchSeen {
  signature: string;
  sinceMs: number;
}

/**
 * Flag 2 with the reconciler's grace (review F1). `seen` is what the previous polls saw (the caller
 * keeps it); the returned `seen` replaces it. After voting closes no ballot is in flight, so every
 * mismatch is a flag at once. While open, a mismatch is a flag only when a reconciler alert backs it
 * or the same mismatch (same outcome, same odd tier) has lasted FLAG2_GRACE_MS; until then flag 2 is
 * off and `pending` holds the neutral line.
 */
export function applyFlag2Grace(
  flags: readonly CountyFlags[],
  input: {
    open: boolean;
    nowMs: number;
    seen: ReadonlyMap<string, MismatchSeen>;
    alerts: ReadonlyMap<string, Readonly<Record<TierRole, AlertRecord[] | null>>>;
    recheckSeconds: number;
  },
): { flags: CountyFlags[]; seen: Map<string, MismatchSeen> } {
  const seen = new Map<string, MismatchSeen>();
  const out = flags.map((f): CountyFlags => {
    const signature = mismatchSignature(f);
    if (signature === null) return f;
    const prev = input.seen.get(f.countyId);
    const sinceMs = prev?.signature === signature ? prev.sinceMs : input.nowMs;
    seen.set(f.countyId, { signature, sinceMs });
    if (!input.open) return f;
    const confirmed =
      hasMismatchAlert(f.countyId, input.alerts.get(f.countyId)) ||
      input.nowMs - sinceMs >= FLAG2_GRACE_MS;
    if (confirmed) return f;
    return {
      ...f,
      flag2: { ...f.flag2, flagged: false, pending: pendingText(input.recheckSeconds) },
      flagged: f.flag1.flagged,
    };
  });
  return { flags: out, seen };
}

/** Refetch the alerts at least this often while a county stays flagged. */
export const ALERTS_REFRESH_MS = 30_000;

export const WAITING_EVIDENCE =
  "Waiting for the reconcilers' alerts (they record what they find within about 50 seconds).";

const capitalize = (t: string): string => (t === '' ? t : t.charAt(0).toUpperCase() + t.slice(1));

/** The three tier ids of a county by role. */
export function countyTiers(cfg: JurisdictionsConfig, countyId: string): Record<TierRole, string> {
  const county = listCounties(cfg).find((c) => c.id === countyId);
  return {
    county: countyId,
    state: county?.stateId ?? '',
    federal: cfg.federal.id,
  };
}

/**
 * A tier's name inside a sentence: "Dallas County", "the State of Texas", "Federal". Ids that are not
 * configured are shown as they are.
 */
export function tierNameInText(cfg: JurisdictionsConfig, tierId: string): string {
  if (tierId === cfg.federal.id) return 'Federal';
  const state = cfg.states.find((s) => s.id === tierId);
  if (state !== undefined) return `the ${state.name}`;
  for (const s of cfg.states) {
    const county = s.counties.find((c) => c.id === tierId);
    if (county !== undefined) return county.name;
  }
  return tierId;
}

/** "Dallas County's", "the State of Texas's", "Federal's". */
function possessive(cfg: JurisdictionsConfig, tierId: string): string {
  return `${tierNameInText(cfg, tierId)}'s`;
}

/** "A", "A and B", "A, B and C". */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] as string}`;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function tierCountsRow(
  counts: ReadonlyMap<string, TierCounts>,
  tierId: string,
  input: {
    electionId: string;
    countyId: string;
  },
) {
  const answer = counts.get(tierId);
  if (answer === undefined || answer.tier !== tierId || answer.electionId !== input.electionId) {
    return undefined;
  }
  return answer.counties.find((c) => c.countyId === input.countyId);
}

function summaryEntry(
  summaries: ReadonlyMap<string, ReconcileSummary>,
  tierId: string,
  input: { electionId: string; countyId: string },
) {
  const answer = summaries.get(tierId);
  if (answer === undefined || answer.tier !== tierId || answer.electionId !== input.electionId) {
    return undefined;
  }
  return answer.counties.find(
    (c) => c.snapshot.countyId === input.countyId && c.snapshot.tier === tierId,
  );
}

/** Every configured county's flags, config order. */
export function computeFlags(
  cfg: JurisdictionsConfig,
  input: {
    electionId: string;
    year: number;
    counts: ReadonlyMap<string, TierCounts>; // GET /counts?election= by tier id
    summaries: ReadonlyMap<string, ReconcileSummary>; // GET /reconcile/summary?election= by tier id
  },
): CountyFlags[] {
  return listCounties(cfg).map((c) => {
    const where = { electionId: input.electionId, countyId: c.id };
    const tiers = countyTiers(cfg, c.id);
    const registered = tierCountsRow(input.counts, c.stateId, where)?.registeredVoters ?? null;

    const numbers = {} as Record<TierRole, TierNumbers>;
    const observations: TierObservation[] = [];
    for (const role of TIER_ROLES) {
      const tierId = tiers[role];
      const entry = summaryEntry(input.summaries, tierId, where);
      const row = tierCountsRow(input.counts, tierId, where);
      numbers[role] = {
        ballots: row?.ballotCount ?? entry?.snapshot.ballotCount ?? null,
        rosterAliases: entry?.rosterAliases ?? null,
      };
      observations.push(
        entry === undefined
          ? {
              role,
              tier: tierId,
              status: 'unreachable',
              digest: null,
              asOf: null,
              detail: 'network',
            }
          : {
              role,
              tier: tierId,
              status: 'ok',
              digest: {
                ballotCount: entry.snapshot.ballotCount,
                submissionCount: entry.snapshot.submissionCount,
                activeSetHash: entry.snapshot.activeSetHash,
                submissionSetHash: entry.snapshot.submissionSetHash,
                totalsHash: entry.snapshot.totalsHash,
              },
              asOf: entry.snapshot.asOf,
              detail: null,
            },
      );
    }

    // Flag 1: more ballots, or more roster aliases, than registered voters (at any tier).
    const reasons: string[] = [];
    const stateName = tierNameInText(cfg, c.stateId);
    if (registered === null) {
      reasons.push('could not check: the state did not answer');
    } else {
      for (const role of TIER_ROLES) {
        const tierId = tiers[role];
        const n = numbers[role];
        const whose = role === 'county' ? '' : ` of ${c.name}`;
        if (n.ballots !== null && n.ballots > registered) {
          reasons.push(
            `${capitalize(possessive(cfg, tierId))} database holds ` +
              `${plural(n.ballots, 'ballot', 'ballots')}${whose}, but ${stateName} has only ` +
              `${plural(registered, 'voter', 'voters')} registered there for ${input.year}.`,
          );
        }
        if (n.rosterAliases !== null && n.rosterAliases > registered) {
          reasons.push(
            `${capitalize(possessive(cfg, tierId))} roster${role === 'county' ? '' : ` for ${c.name}`} ` +
              `lists ${plural(n.rosterAliases, 'voting alias', 'voting aliases')}, but only ` +
              `${plural(registered, 'voter is', 'voters are')} registered there for ${input.year}.`,
          );
        }
      }
    }
    const flag1Flagged = registered !== null && reasons.length > 0;

    // Flag 2: the three snapshots do not all match (two of three names the odd tier).
    const observed = observations.filter((o) => o.status === 'ok');
    const missing = observations.filter((o) => o.status !== 'ok');
    let decision: CountyDecision | null = null;
    let flag2Flagged = false;
    let reason: string | null = null;
    let unchecked: string | null = null;
    if (observed.length < 2) {
      unchecked = `could not check: ${missing.length} of 3 databases did not answer`;
    } else {
      decision = decideCountyOutcome(observations);
      if (observed.length === 3) {
        if (decision.outcome === 'two_of_three' && decision.oddTier !== null) {
          flag2Flagged = true;
          reason = `The databases don't match: ${possessive(cfg, decision.oddTier)} differs from the other two.`;
        } else if (decision.outcome === 'withheld') {
          flag2Flagged = true;
          reason = "The databases don't match: all three differ.";
        }
      } else if (decision.outcome === 'withheld') {
        const [a, b] = observed as [TierObservation, TierObservation];
        const absent = missing[0] as TierObservation;
        flag2Flagged = true;
        reason =
          `${capitalize(possessive(cfg, a.tier))} and ${possessive(cfg, b.tier)} databases ` +
          `differ (${tierNameInText(cfg, absent.tier)} did not answer).`;
      } else {
        const absent = missing[0] as TierObservation;
        unchecked =
          `could not check fully: ${tierNameInText(cfg, absent.tier)} did not answer (the other ` +
          'two databases match)';
      }
    }
    return {
      countyId: c.id,
      registered,
      numbers,
      flag1: { flagged: flag1Flagged, reasons },
      flag2: { flagged: flag2Flagged, decision, reason, unchecked },
      flagged: flag1Flagged || flag2Flagged,
    };
  });
}

/** The short reasons of a flagged county, for the map's text and its table column. With `cfg`
 *  the databases reason names the odd tier. */
export function shortFlagReasons(cfg: JurisdictionsConfig | undefined, f: CountyFlags): string[] {
  const out: string[] = [];
  if (f.flag1.flagged) out.push('more votes than registered');
  if (f.flag2.flagged) {
    const odd = f.flag2.decision?.outcome === 'two_of_three' ? f.flag2.decision.oddTier : null;
    out.push(
      odd === null || cfg === undefined
        ? "the databases don't match"
        : `the databases don't match (odd one: ${tierNameInText(cfg, odd)})`,
    );
  }
  return out;
}

/** The data table's 'Cheating flag' column: "Flagged: <reasons>", "No" or "not checked". */
export function flagTableColumn(
  flags: readonly CountyFlags[],
  cfg?: JurisdictionsConfig,
): MapColumn {
  const byId = new Map(flags.map((f) => [f.countyId, f]));
  return {
    header: 'Cheating flag',
    value: (countyId) => {
      const f = byId.get(countyId);
      if (f === undefined) return 'not checked';
      if (f.flagged) return `Flagged: ${shortFlagReasons(cfg, f).join('; ')}`;
      if (f.flag2.decision === null) return 'not checked';
      return 'No';
    },
  };
}

/** Refetch the alerts when the three digests changed, or after ALERTS_REFRESH_MS. */
export function alertsDue(
  prev: { key: string; atMs: number } | null,
  key: string,
  nowMs: number,
): boolean {
  if (prev === null || prev.key !== key) return true;
  return nowMs - prev.atMs >= ALERTS_REFRESH_MS;
}

/** The key alertsDue compares: the county's three snapshot digests, in role order. */
export function countyDigestKey(
  cfg: JurisdictionsConfig,
  summaries: ReadonlyMap<string, ReconcileSummary>,
  electionId: string,
  countyId: string,
): string {
  const tiers = countyTiers(cfg, countyId);
  return JSON.stringify(
    TIER_ROLES.map((role) => {
      const s = summaryEntry(summaries, tiers[role], { electionId, countyId })?.snapshot;
      return s === undefined
        ? null
        : [s.ballotCount, s.submissionCount, s.activeSetHash, s.submissionSetHash, s.totalsHash];
    }),
  );
}

// ---- evidence: the reconcilers' alerts in words ----

interface HoldGroup {
  holders: string[];
  lackers: string[];
  tcs: Set<string>;
  overflow: number;
}

/**
 * The three tiers' alerts about one county in plain words. Ballot differences are grouped by who
 * holds them and who lacks them; the rest by the tiers they name. Nothing yet: the waiting text.
 */
export function evidenceLines(
  cfg: JurisdictionsConfig,
  countyId: string,
  alerts: Readonly<Record<TierRole, AlertRecord[] | null>>,
): string[] {
  const tiers = countyTiers(cfg, countyId);
  const order = [tiers.county, tiers.state, tiers.federal];
  const rank = (t: string): number => {
    const i = order.indexOf(t);
    return i < 0 ? order.length : i;
  };
  const sortTiers = (ids: Iterable<string>): string[] =>
    [...new Set(ids)].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  const name = (t: string): string => tierNameInText(cfg, t);

  // Every alert once (the same alert can only come from its own observer's list).
  const seen = new Set<string>();
  const all: AlertRecord['body'][] = [];
  for (const role of TIER_ROLES) {
    for (const a of alerts[role] ?? []) {
      if (a.body.countyId !== countyId) continue;
      const key = `${a.body.observer}/${a.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(a.body);
    }
  }

  // Ballots: per tracking code, who holds it and who lacks it.
  const holders = new Map<string, Set<string>>();
  const lackers = new Map<string, Set<string>>();
  const note = (tc: string, holder: string, lacker: string): void => {
    (holders.get(tc) ?? holders.set(tc, new Set()).get(tc))?.add(holder);
    (lackers.get(tc) ?? lackers.set(tc, new Set()).get(tc))?.add(lacker);
  };
  const conflicts = new Map<string, Set<string>>(); // pair -> alias/seq
  const totals = new Set<string>(); // unordered pairs
  const invalid = new Map<string, Set<string>>(); // observer -> alias/seq
  const snapshot = new Set<string>();
  const unreachable = new Set<string>(); // observer -> peer (ordered)
  const overflow: { a: string; b: string; n: number }[] = [];
  const equivocation = new Map<string, Set<string>>();
  const confirmation = new Map<string, Set<string>>();
  const pair = (a: string, b: string): string => sortTiers([a, b]).join('|');
  const addTo = (m: Map<string, Set<string>>, k: string, v: string): void => {
    (m.get(k) ?? m.set(k, new Set()).get(k))?.add(v);
  };

  for (const b of all) {
    switch (b.kind) {
      case 'missing_ballot':
        note(b.tc, b.peer, b.observer);
        break;
      case 'extra_ballot':
        note(b.tc, b.observer, b.peer);
        break;
      case 'conflicting_ballot':
        addTo(conflicts, pair(b.observer, b.peer), `${b.alias}/${b.seq}`);
        break;
      case 'totals_mismatch':
        totals.add(pair(b.observer, b.peer));
        break;
      case 'stored_ballot_invalid':
        addTo(invalid, b.observer, `${b.alias}/${b.seq}`);
        break;
      case 'snapshot_mismatch':
        snapshot.add(pair(b.observer, b.peer));
        break;
      case 'peer_unreachable':
        unreachable.add(`${b.observer}|${b.peer}`);
        break;
      case 'diff_overflow':
        overflow.push({ a: b.observer, b: b.peer, n: b.itemCount });
        break;
      case 'equivocation':
        addTo(equivocation, b.observer, `${b.alias}/${b.seq}`);
        break;
      case 'confirmation_mismatch':
        addTo(confirmation, b.observer, `${b.alias}/${b.seq}`);
        break;
    }
  }

  // Group the tracking codes by (holders, lackers).
  const groups = new Map<string, HoldGroup>();
  for (const [tc, hs] of holders) {
    const h = sortTiers(hs);
    const l = sortTiers([...(lackers.get(tc) ?? [])].filter((t) => !hs.has(t)));
    if (l.length === 0) continue;
    const key = `${h.join('|')}>${l.join('|')}`;
    const g = groups.get(key) ?? { holders: h, lackers: l, tcs: new Set<string>(), overflow: 0 };
    g.tcs.add(tc);
    groups.set(key, g);
  }
  const ordered = [...groups.values()].sort(
    (x, y) =>
      rank(x.holders[0] ?? '') - rank(y.holders[0] ?? '') ||
      x.holders.length - y.holders.length ||
      y.tcs.size - x.tcs.size,
  );
  const extraLines: string[] = [];
  for (const o of overflow) {
    const g = ordered.find((x) => {
      const members = new Set([...x.holders, ...x.lackers]);
      return members.has(o.a) && members.has(o.b);
    });
    if (g !== undefined) g.overflow = Math.max(g.overflow, o.n);
    else {
      extraLines.push(
        `${capitalize(name(o.a))} and ${name(o.b)} differ in at least ` +
          `${plural(o.n, 'ballot', 'ballots')}.`,
      );
    }
  }

  const lines: string[] = [];
  for (const g of ordered) {
    const n = plural(g.tcs.size, 'ballot', 'ballots');
    let line: string;
    if (g.holders.length === 1) {
      const lackText =
        g.lackers.length === 1
          ? `${name(g.lackers[0] as string)} doesn't`
          : `${joinNames(g.lackers.map(name))} don't`;
      line = `${capitalize(possessive(cfg, g.holders[0] as string))} database holds ${n} that ${lackText}`;
    } else {
      const lackText =
        g.lackers.length === 1
          ? `${possessive(cfg, g.lackers[0] as string)} database doesn't`
          : `${joinNames(g.lackers.map(name))} don't`;
      line = `${capitalize(joinNames(g.holders.map(name)))} hold ${n} that ${lackText}`;
    }
    if (g.overflow > g.tcs.size) line += ` (at least ${g.overflow} in all)`;
    lines.push(`${line}.`);
  }
  lines.push(...extraLines);

  for (const [p, keys] of conflicts) {
    const [a, b] = p.split('|') as [string, string];
    lines.push(
      `${capitalize(name(a))} and ${name(b)} hold different ballots under ` +
        `${plural(keys.size, 'ballot number', 'ballot numbers')}.`,
    );
  }

  // Sealed totals: the tier both others name, else each pair.
  if (totals.size > 0) {
    const pairs = [...totals].map((p) => p.split('|') as [string, string]);
    let named: string | null = null;
    if (pairs.length === 2) {
      const [p, q] = pairs as [[string, string], [string, string]];
      named = p.find((t) => q.includes(t)) ?? null;
    }
    if (named !== null) {
      lines.push(
        `${capitalize(possessive(cfg, named))} sealed totals differ from the other two databases'.`,
      );
    } else {
      for (const [a, b] of pairs) {
        lines.push(
          `${capitalize(possessive(cfg, a))} and ${possessive(cfg, b)} sealed totals differ.`,
        );
      }
    }
  }

  for (const [observer, keys] of invalid) {
    lines.push(
      keys.size === 1
        ? `1 of ${possessive(cfg, observer)} stored ballots no longer matches its tracking code ` +
            '(changed after it was cast).'
        : `${keys.size} of ${possessive(cfg, observer)} stored ballots no longer match their ` +
            'tracking codes (changed after they were cast).',
    );
  }
  for (const p of snapshot) {
    const [a, b] = p.split('|') as [string, string];
    lines.push(
      `${capitalize(name(a))} and ${name(b)} report numbers their ballot lists don't explain.`,
    );
  }
  for (const p of unreachable) {
    const [a, b] = p.split('|') as [string, string];
    lines.push(`${capitalize(name(a))} could not reach ${name(b)} for more than 5 minutes.`);
  }
  for (const [observer, keys] of equivocation) {
    lines.push(
      `${capitalize(name(observer))} received ${plural(keys.size, 'ballot', 'ballots')} submitted ` +
        'twice with different tracking codes (equivocation).',
    );
  }
  for (const [observer, keys] of confirmation) {
    lines.push(
      `${capitalize(name(observer))} holds ${plural(keys.size, 'ballot', 'ballots')} whose voters ` +
        'reported a signed confirmation from another database naming a different ballot.',
    );
  }
  return lines.length === 0 ? [WAITING_EVIDENCE] : lines;
}
