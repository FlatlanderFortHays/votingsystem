// The election wizard (Phase 5a, DESIGN 15, 20): the "Simulated elections" list, the New election
// form and each election's page of steps. Pure (no DOM, no Vite), so web/test covers it.
//
// Rules kept here:
// - Election names and team names are untrusted free text (anyone may type them): the page renders
//   them only as text, never in a URL or an attribute that is interpreted.
// - The form's percentages go only to the simulator (POST /sim/elections); no tier sees them.
// - A setup step is checked off only from data verified in this browser against the federal key
//   pinned in the site's build (records, trustee proofs, the signed manifest, each tier's signed
//   record). The simulator's job text is shown as a note, never as a check.
// - Federal's election list and its counts are unsigned; they are labelled as federal's claims.
// - Phase 5b: the Winner column says what federal's signed results say (each result entry's
//   signature checked here against federal's pinned key), labelled "federal says".
import {
  drawElectionForm,
  ELECTION_STATE_ORDER,
  electionFormIssues,
  headlineContest,
  listCounties,
  listTrustees,
  SimCreateElectionRequestSchema,
  type ElectionDetail,
  type ElectionList,
  type ElectionState,
  type FormIssue,
  type JurisdictionsConfig,
  type SimElectionForm,
  type SimElectionView,
  type SimTeam,
  type TierCounts,
  type TierResults,
} from '@vs/shared';
import { verifyResultEntry } from '@vs/crypto/election';
import {
  STATE_LABELS,
  trusteeProofRows,
  verifiedManifestHash,
  verifiedManifestFacts,
  type FederalVerification,
  type ManifestFacts,
  type TierRow,
} from './election.js';
import { percentText } from './map.js';
import type { ProgressMark } from './register-flow.js';

// ---- the New election form ----

export interface FormRow {
  optionId: string;
  /** The template's label, shown as a hint ("Team C in the template"). */
  templateLabel: string;
  required: boolean;
  /** Optional options: whether it runs in this election (required ones always run). */
  runs: boolean;
  label: string;
  /** As typed: whole numbers only. */
  percent: string;
}

export interface ElectionFormState {
  title: string;
  rows: FormRow[];
}

/** The form filled from a draw (or any valid form): one row per headline option, template order. */
export function formFromDraw(cfg: JurisdictionsConfig, draw: SimElectionForm): ElectionFormState {
  const headline = headlineContest(cfg);
  const byId = new Map(draw.options.map((o) => [o.optionId, o]));
  return {
    title: draw.title,
    rows: headline.options.map((o) => {
      const drawn = byId.get(o.optionId);
      return {
        optionId: o.optionId,
        templateLabel: o.label,
        required: o.optional !== true,
        runs: drawn !== undefined,
        label: drawn?.label ?? o.label,
        percent: drawn === undefined ? '' : String(drawn.percent),
      };
    }),
  };
}

/** A fresh random draw (Re-roll): Randomize's draw, as an editable form. */
export function drawForm(
  cfg: JurisdictionsConfig,
  year: number,
  random: () => number,
): ElectionFormState {
  return formFromDraw(cfg, drawElectionForm(cfg, year, random));
}

/** "60" -> 60; anything that is not 1 to 3 digits -> NaN (refused by the checks). */
export function parsePercent(text: string): number {
  const t = text.trim();
  return /^\d{1,3}$/.test(t) ? Number(t) : Number.NaN;
}

/** Trimmed and in Unicode NFC, as the servers require (the visitor need not care). */
function clean(text: string): string {
  return text.trim().normalize('NFC');
}

/** The POST /sim/elections body the form stands for (the running options, ballot order). */
export function formRequest(form: ElectionFormState): {
  title: string;
  options: { optionId: string; label: string; percent: number }[];
} {
  return {
    title: clean(form.title),
    options: form.rows
      .filter((r) => r.required || r.runs)
      .map((r) => ({
        optionId: r.optionId,
        label: clean(r.label),
        percent: parsePercent(r.percent),
      })),
  };
}

/** The server's own checks (shared with the simulator), run on what would be sent. */
export function formIssues(cfg: JurisdictionsConfig, form: ElectionFormState): FormIssue[] {
  return electionFormIssues(cfg, formRequest(form));
}

/** "name is empty" -> "Name is empty." */
export function issueSentence(message: string): string {
  const t = message.trim();
  if (t === '') return t;
  const first = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** Issues per field key ('title', 'total', 'options', 'label:<id>', 'percent:<id>'). */
export function issuesByField(issues: readonly FormIssue[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const i of issues) {
    const list = out.get(i.field) ?? [];
    list.push(issueSentence(i.message));
    out.set(i.field, list);
  }
  return out;
}

/** The live total of the running teams' percentages ("Total: 100%"); null while one is invalid. */
export function formTotal(form: ElectionFormState): { total: number | null; text: string } {
  let total = 0;
  for (const r of form.rows) {
    if (!(r.required || r.runs)) continue;
    const p = parsePercent(r.percent);
    if (!Number.isInteger(p)) return { total: null, text: 'Total: –' };
    total += p;
  }
  return { total, text: `Total: ${total}%` };
}

/** The request to send, or null while the form has issues. */
export function validRequest(
  cfg: JurisdictionsConfig,
  form: ElectionFormState,
): SimElectionForm | null {
  const body = formRequest(form);
  if (electionFormIssues(cfg, body).length > 0) return null;
  const parsed = SimCreateElectionRequestSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** Edits, as pure updates. */
export function setTitle(form: ElectionFormState, title: string): ElectionFormState {
  return { ...form, title };
}

export function setRow(
  form: ElectionFormState,
  optionId: string,
  change: Partial<Pick<FormRow, 'runs' | 'label' | 'percent'>>,
): ElectionFormState {
  return {
    ...form,
    rows: form.rows.map((r) =>
      r.optionId !== optionId
        ? r
        : {
            ...r,
            ...change,
            runs: r.required ? true : (change.runs ?? r.runs),
            // A team that starts running needs a percentage: 1 is the least it may have.
            percent:
              change.runs === true && !r.runs && r.percent === ''
                ? '1'
                : (change.percent ?? r.percent),
          },
    ),
  };
}

// ---- the list ----

export const LIST_REFRESH_MS = 30_000;
export const MAX_TURNOUT_ELECTIONS = 10;

/** The teams in one line, ballot order: "Team A · Team B · Team C". */
export function teamsText(teams: readonly { label: string }[]): string {
  return teams.map((t) => t.label).join(' · ');
}

/** Federal's unsigned claim about an election's state, labelled as such. */
export function federalStateClaim(list: ElectionList | null, electionId: string): string {
  if (list === null) return '–';
  const found = list.elections.find((e) => e.electionId === electionId);
  return found === undefined
    ? 'not listed by federal'
    : `federal says ${STATE_LABELS[found.state]}`;
}

/** Federal's unsigned state for an election, or null. */
export function federalState(list: ElectionList | null, electionId: string): ElectionState | null {
  return list?.elections.find((e) => e.electionId === electionId)?.state ?? null;
}

export interface TurnoutSummary {
  /** Ballots in this election as federal counts them, summed over the counties. */
  ballots: number | null;
  /** Registered voters for the election's year, summed over the three states' registries. */
  registered: number | null;
  /** States that answered / states configured. */
  states: { answered: number; total: number };
}

/**
 * The turnout of one election from federal's and the states' GET /counts?election= answers (keyed
 * by tier id). Ballots come from federal; registered voters from each state's registry, for the
 * election's year (the server picks the year from the manifest it stored).
 */
export function turnoutSummary(
  cfg: JurisdictionsConfig,
  electionId: string,
  answers: ReadonlyMap<string, TierCounts>,
): TurnoutSummary {
  const fed = answers.get(cfg.federal.id);
  let ballots: number | null = null;
  if (fed !== undefined && fed.tier === cfg.federal.id && fed.electionId === electionId) {
    ballots = fed.counties.reduce((n, c) => n + (c.ballotCount ?? 0), 0);
  }
  let registered: number | null = null;
  let answered = 0;
  for (const s of cfg.states) {
    const a = answers.get(s.id);
    if (a === undefined || a.tier !== s.id || a.electionId !== electionId) continue;
    answered += 1;
    registered = (registered ?? 0) + a.counties.reduce((n, c) => n + (c.registeredVoters ?? 0), 0);
  }
  return { ballots, registered, states: { answered, total: cfg.states.length } };
}

/** "42% (55 of 130 registered)", "55 ballots" or "–". */
export function turnoutSummaryText(t: TurnoutSummary | null): string {
  if (t === null || t.ballots === null) return '–';
  const ballots = `${t.ballots} ballot${t.ballots === 1 ? '' : 's'}`;
  if (t.registered === null || t.registered === 0) return ballots;
  const partial = t.states.answered < t.states.total ? ' (some states did not answer)' : '';
  return `${percentText(t.ballots / t.registered)} (${t.ballots} of ${t.registered} registered)${partial}`;
}

export interface ElectionListRow {
  electionId: string;
  title: string; // untrusted text
  year: number;
  teams: string; // untrusted text
  status: string;
  turnout: string;
  winner: string;
}

/** The Winner cell: "Counting" while TALLYING; federal's verified result once CERTIFIED; else "–". */
function winnerCell(
  state: ElectionState | null,
  electionId: string,
  winners: ReadonlyMap<string, string>,
): string {
  if (state === 'TALLYING') return 'Counting';
  if (state === 'CERTIFIED') return winners.get(electionId) ?? 'Certified';
  return '–';
}

/**
 * The list's rows from the simulator's elections (newest first), federal's list, turnouts and the
 * winners (election id -> federalWinnerText) of the certified ones.
 */
export function electionListRows(
  elections: readonly SimElectionView[],
  federal: ElectionList | null,
  turnouts: ReadonlyMap<string, TurnoutSummary>,
  winners: ReadonlyMap<string, string> = new Map(),
): ElectionListRow[] {
  return elections.map((e) => ({
    electionId: e.electionId,
    title: e.title,
    year: e.year,
    teams: teamsText(e.teams),
    status: federalStateClaim(federal, e.electionId),
    turnout: turnoutSummaryText(turnouts.get(e.electionId) ?? null),
    winner: winnerCell(federalState(federal, e.electionId), e.electionId, winners),
  }));
}

/** The certified elections among the newest 10 whose results the list fetches from federal. */
export function winnerCandidates(
  elections: readonly SimElectionView[],
  federal: ElectionList | null,
): string[] {
  return elections
    .slice(0, MAX_TURNOUT_ELECTIONS)
    .filter((e) => federalState(federal, e.electionId) === 'CERTIFIED')
    .map((e) => e.electionId);
}

/**
 * "federal says <team>" from federal's GET /results: every entry verified here (federal's pinned
 * key, one accepted basis hash, a configured county), federal's counted headline numbers summed;
 * "federal says Tie"; with " (n counties not counted by federal)" when some are disputed, withheld
 * or missing. Null when nothing verifies (or nothing was counted).
 */
export function federalWinnerText(
  cfg: JurisdictionsConfig,
  answer: TierResults,
  teams: readonly SimTeam[],
): string | null {
  const key = cfg.federal.publicKey;
  if (key === null || answer.tier !== cfg.federal.id) return null;
  if (answer.basis.status !== 'accepted' || answer.basis.basisHash === null) return null;
  const counties = listCounties(cfg).map((c) => c.id);
  const contestId = headlineContest(cfg).contestId;
  const votes = teams.map(() => 0);
  const seen = new Set<string>();
  let counted = 0;
  for (const entry of answer.results) {
    const check = verifyResultEntry(entry, {
      tierId: cfg.federal.id,
      tierPublicKey: key,
      electionId: answer.electionId,
      basisHash: answer.basis.basisHash,
      countyIds: counties,
    });
    if (!check.ok) return null;
    if (seen.has(check.body.countyId)) return null;
    seen.add(check.body.countyId);
    if (check.body.status !== 'counted' || check.body.contests === null) continue;
    counted += 1;
    const contest = check.body.contests.find((c) => c.contestId === contestId);
    if (contest === undefined) continue;
    teams.forEach((t, i) => {
      votes[i] =
        (votes[i] as number) + (contest.options.find((o) => o.optionId === t.optionId)?.count ?? 0);
    });
  }
  if (counted === 0) return null;
  const top = Math.max(0, ...votes);
  const leaders = teams.filter((_, i) => votes[i] === top);
  const winner =
    top === 0 ? 'no votes' : leaders.length === 1 ? (leaders[0] as SimTeam).label : 'Tie';
  const notCounted = counties.length - counted;
  return (
    `federal says ${winner}` +
    (notCounted > 0
      ? ` (${notCounted} ${notCounted === 1 ? 'county' : 'counties'} not counted by federal)`
      : '')
  );
}

/** The elections whose turnout is fetched: the newest 10 that federal lists as open or later. */
export function turnoutCandidates(
  elections: readonly SimElectionView[],
  federal: ElectionList | null,
): string[] {
  const later: ReadonlySet<ElectionState> = new Set<ElectionState>([
    'OPEN',
    'CLOSED',
    'TALLYING',
    'CERTIFIED',
  ]);
  return elections
    .slice(0, MAX_TURNOUT_ELECTIONS)
    .filter((e) => {
      const s = federalState(federal, e.electionId);
      return s !== null && later.has(s);
    })
    .map((e) => e.electionId);
}

// ---- one election's page: the setup steps ----

export type SetupStepId = 'created' | 'ceremony' | 'trustees' | 'manifest' | 'followers' | 'open';

export interface SetupStep {
  id: SetupStepId;
  label: string;
  detail: string;
  mark: ProgressMark;
}

/** The followers' view: how many states and counties hold the manifest and have it open. */
export interface FollowerTally {
  total: number;
  /** Tiers whose stored manifest is the one this browser verified (and whose record verifies). */
  holding: number;
  /** ... and whose last verified record says OPEN. */
  open: number;
  /** Tiers whose answer disagrees with federal's verified records. */
  mismatched: number;
}

/** Counts the state and county rows (tierRow already checked every signature in the browser). */
export function followerTally(rows: readonly TierRow[], v: FederalVerification): FollowerTally {
  const hash = verifiedManifestHash(v);
  let holding = 0;
  let open = 0;
  let mismatched = 0;
  for (const r of rows) {
    if (r.kind === 'federal') continue;
    if (r.status === 'mismatch') mismatched += 1;
    const consistent = r.status === 'match' || r.status === 'behind';
    if (consistent && hash !== null && r.manifestHash === hash) {
      holding += 1;
      if (r.state === 'OPEN') open += 1;
    }
  }
  return { total: rows.filter((r) => r.kind !== 'federal').length, holding, open, mismatched };
}

function verifiedStates(v: FederalVerification): ElectionState[] {
  return v.records.verified.map((r) => r.record.to);
}

/**
 * The setup steps of an election, each checked off only from what this browser verified: the
 * federal records (signature and hash chain against the pinned key), each trustee's proof of
 * knowledge, the signed manifest, and the states' and counties' own signed records.
 */
export function setupSteps(
  cfg: JurisdictionsConfig,
  input: {
    detail: ElectionDetail | null;
    verification: FederalVerification | null;
    followers: FollowerTally | null;
  },
): SetupStep[] {
  const { detail, verification: v } = input;
  const states = v === null ? [] : verifiedStates(v);
  const has = (s: ElectionState) => states.includes(s);
  const reached = (s: ElectionState) =>
    states.some((x) => ELECTION_STATE_ORDER.indexOf(x) >= ELECTION_STATE_ORDER.indexOf(s));
  const trustees = detail === null ? [] : trusteeProofRows(cfg, detail);
  const proofsOk = trustees.filter((t) => t.proofOk).length;
  const badProof = trustees.some((t) => t.uploaded && !t.proofOk);
  const facts = v === null ? null : verifiedManifestFacts(v);
  const manifestRefused = v?.manifest != null && !v.manifest.ok;
  const recordsRefused = v !== null && !v.records.ok;
  const f = input.followers;

  // Each step: done when verified; current when it is the first not done; failed on a refusal.
  const raw: { id: SetupStepId; label: string; detail: string; done: boolean; failed: boolean }[] =
    [
      {
        id: 'created',
        label: 'Election created',
        detail: "Federal's signed record 1 (Draft), verified in this browser.",
        done: has('DRAFT'),
        failed: recordsRefused && !has('DRAFT'),
      },
      {
        id: 'ceremony',
        label: 'Key ceremony started',
        detail: "Federal's signed record 2 (Key ceremony), verified in this browser.",
        done: reached('KEY_CEREMONY'),
        failed: recordsRefused && has('DRAFT') && !reached('KEY_CEREMONY'),
      },
      {
        id: 'trustees',
        label: `Trustee keys and proofs: ${proofsOk} of ${trustees.length || listTrustees(cfg).length}`,
        detail:
          'Each of the four trustees uploads a public key with a proof that it holds the matching ' +
          'secret; every proof is checked in this browser.',
        done: trustees.length > 0 && proofsOk === trustees.length,
        failed: badProof,
      },
      {
        id: 'manifest',
        label: 'Signed manifest',
        detail:
          facts === null
            ? "Federal's signed manifest, checked against the federal key built into this site."
            : `Verified in this browser: "${facts.title}", year ${facts.year}, teams ${teamsText(facts.teams)}.`,
        done: facts !== null,
        failed: manifestRefused,
      },
      {
        id: 'followers',
        label:
          f === null
            ? 'Every state and county follows'
            : `Every state and county follows: ${f.holding} of ${f.total}`,
        detail:
          "Each state and county pulled federal's records and manifest and checked them itself; " +
          'this browser checks the record each one signed for.',
        done: f !== null && facts !== null && f.total > 0 && f.holding === f.total,
        failed: f !== null && f.mismatched > 0,
      },
      {
        id: 'open',
        label:
          f === null || !has('OPEN')
            ? 'Voting open'
            : `Voting open: ${f.open} of ${f.total} following`,
        detail: "Federal's signed record 3 (Open), verified in this browser.",
        done: has('OPEN'),
        failed: recordsRefused && reached('KEY_CEREMONY') && !has('OPEN'),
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

/** The election's state as this browser verified it (the newest verified record), else null. */
export function verifiedState(v: FederalVerification | null): ElectionState | null {
  return v?.records.head?.state ?? null;
}

/** The heading facts: from the verified manifest once there is one, else the simulator's entry. */
export function electionHeading(
  facts: ManifestFacts | null,
  sim: SimElectionView | null,
): { title: string; year: number | null; teams: string; source: 'manifest' | 'simulator' | null } {
  if (facts !== null) {
    return {
      title: facts.title,
      year: facts.year,
      teams: teamsText(facts.teams),
      source: 'manifest',
    };
  }
  if (sim !== null) {
    return { title: sim.title, year: sim.year, teams: teamsText(sim.teams), source: 'simulator' };
  }
  return { title: 'Simulated election', year: null, teams: '', source: null };
}

/** "Simulated voters registered for 2027: 120 of 300". */
export function registeredVotersLine(
  cfg: JurisdictionsConfig,
  year: number,
  voters: readonly { countyId: string; defaultTarget: number; registered: number }[],
): { registered: number; target: number; text: string } {
  const counties = new Set(listCounties(cfg).map((c) => c.id));
  let registered = 0;
  let target = 0;
  for (const v of voters) {
    if (!counties.has(v.countyId)) continue;
    registered += v.registered;
    target += v.defaultTarget;
  }
  return {
    registered,
    target,
    text: `Simulated voters registered for ${year}: ${registered} of ${target}`,
  };
}
