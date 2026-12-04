// Simulate cheating (DESIGN 11.4, 20; Phase 5b spec 9.2, 12): the three ways a dishonest insider
// with database rights could change a simulator election before the count, what each one does and
// what should catch it. The form's checks, the POST /sim/cheat body, the confirm text and the list
// of cheats done. Team names are untrusted text: they only ever appear as text. Pure: no DOM.
import {
  SIM_CHEAT,
  SimCheatRequestSchema,
  listCounties,
  stateOfCounty,
  type JurisdictionsConfig,
  type SimCheatMethod,
  type SimCheatRequest,
  type SimCheatView,
} from '@vs/shared';
import { tierNameInText } from './flags.js';

export interface CheatMethodInfo {
  method: SimCheatMethod;
  label: string;
  /** Whose database is written: the county's own, or its state's copy. */
  who: 'county' | 'state';
  description: string;
  /** What should catch it. */
  expect: string;
}

export const CHEAT_METHODS: readonly CheatMethodInfo[] = [
  {
    method: 'stuff',
    label: 'A county stuffs ballots',
    who: 'county',
    description:
      'Adds N fake ballots for the team you choose under made-up aliases, with valid encryption ' +
      "proofs but no voter's passkey signature, and adds N made-up voting keys to the county's " +
      'roster. The county signs the board entries with its own key.',
    expect:
      "The state's and federal's reconcilers find ballots the county holds that they don't, and " +
      'the roster may exceed the registered voters.',
  },
  {
    method: 'toss',
    label: 'A county tosses ballots',
    who: 'county',
    description:
      "Deletes N random voters' ballots from the county's database (switching off its " +
      'append-only guard for one transaction) and takes them out of its sealed totals.',
    expect: 'The state and federal find ballots the county no longer holds.',
  },
  {
    method: 'edit',
    label: 'A state edits stored ballots',
    who: 'state',
    description:
      "Rewrites N of the county's ballots in the state's database into a fresh, valid encryption " +
      "for the team you choose, keeps their tracking codes, and adjusts the state's sealed totals.",
    expect:
      "The state's own check finds ballots that no longer match their tracking codes, and its " +
      "sealed totals differ from the county's and federal's.",
  },
];

export function cheatMethodInfo(method: SimCheatMethod): CheatMethodInfo {
  return CHEAT_METHODS.find((m) => m.method === method) as CheatMethodInfo;
}

/** The form as typed. `optionId` is ignored for toss; `count` is the text of the number input. */
export interface CheatForm {
  method: SimCheatMethod;
  countyId: string;
  optionId: string;
  count: string;
}

/** "12" -> 12; anything that is not a whole number 1..50 -> null. */
export function parseCheatCount(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,3}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= SIM_CHEAT.maxBallots ? n : null;
}

export function cheatFormIssues(
  form: CheatForm,
  teams: readonly { optionId: string }[],
  cfg?: JurisdictionsConfig,
): { field: 'countyId' | 'optionId' | 'count'; message: string }[] {
  const issues: { field: 'countyId' | 'optionId' | 'count'; message: string }[] = [];
  if (form.countyId === '') {
    issues.push({ field: 'countyId', message: 'Choose whose ballots.' });
  } else if (cfg !== undefined && !listCounties(cfg).some((c) => c.id === form.countyId)) {
    issues.push({ field: 'countyId', message: 'Choose a county from the list.' });
  }
  if (form.method !== 'toss') {
    if (form.optionId === '') issues.push({ field: 'optionId', message: 'Choose a team.' });
    else if (!teams.some((t) => t.optionId === form.optionId)) {
      issues.push({ field: 'optionId', message: "Choose a team on this election's ballot." });
    }
  }
  if (parseCheatCount(form.count) === null) {
    issues.push({
      field: 'count',
      message: `Enter a whole number from 1 to ${SIM_CHEAT.maxBallots}.`,
    });
  }
  return issues;
}

/** The POST /sim/cheat body, or null when the form is not valid. */
export function cheatRequest(electionId: string, form: CheatForm): SimCheatRequest | null {
  const count = parseCheatCount(form.count);
  if (count === null || form.countyId === '') return null;
  const parsed = SimCheatRequestSchema.safeParse({
    electionId,
    method: form.method,
    countyId: form.countyId,
    optionId: form.method === 'toss' ? null : form.optionId === '' ? undefined : form.optionId,
    count,
  });
  return parsed.success ? parsed.data : null;
}

/** Whose database is written: "Dallas County" (stuff, toss) or "State of Texas" (edit). */
export function cheatTargetName(
  cfg: JurisdictionsConfig,
  form: Pick<CheatForm, 'method' | 'countyId'>,
): string {
  const county = listCounties(cfg).find((c) => c.id === form.countyId);
  if (county === undefined) return form.countyId;
  if (form.method === 'edit') {
    let stateId: string;
    try {
      stateId = stateOfCounty(cfg, form.countyId);
    } catch {
      return county.stateName;
    }
    return cfg.states.find((s) => s.id === stateId)?.name ?? county.stateName;
  }
  return county.name;
}

export function cheatConfirmText(tierName: string): string {
  return `This writes straight into ${tierName}'s database, as a dishonest insider would. Only a demo reset undoes it.`;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "12:03" in local time ('' for a bad timestamp). */
function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const ballots = (n: number) => `${n} ${n === 1 ? 'ballot' : 'ballots'}`;

/**
 * One cheat done, e.g. "12:03 · Dallas County stuffed 12 ballots for Blue Herons (12 written)".
 * `labels` maps the election's option ids to the verified team names (untrusted text).
 */
export function cheatEntryText(
  cfg: JurisdictionsConfig,
  c: SimCheatView,
  labels: ReadonlyMap<string, string>,
): string {
  const time = clock(c.at);
  const prefix = time === '' ? '' : `${time} · `;
  const tier = (id: string) => {
    const t = tierNameInText(cfg, id);
    return t.startsWith('the ') ? t.slice(4) : t;
  };
  const team = c.optionId === null ? '' : (labels.get(c.optionId) ?? c.optionId);
  switch (c.method) {
    case 'stuff':
      return `${prefix}${tier(c.tierId)} stuffed ${ballots(c.requested)} for ${team} (${c.affected} written)`;
    case 'toss':
      return `${prefix}${tier(c.tierId)} tossed ${ballots(c.requested)} (${c.affected} deleted)`;
    case 'edit':
      return (
        `${prefix}${tier(c.tierId)} edited ${c.requested} of ${tier(c.countyId)}'s ballots for ` +
        `${team} (${c.affected} rewritten)`
      );
  }
}
