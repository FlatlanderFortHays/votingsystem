// Which Phase 5b sections an election's page shows (DESIGN 15, 20; Phase 5b spec 9.2): Cheating
// checks from OPEN on, Simulate cheating while OPEN or CLOSED (before the count), Count from CLOSED
// on, Totals from TALLYING on. Every input is what this browser verified (federal's signed records
// against the pinned key) or the simulator's status. Pure: no DOM, so web/test covers it.
import { SIM_CHEAT, type ElectionState } from '@vs/shared';

export type SectionState = { show: false } | { show: true; enabled: boolean; note: string | null };

const HIDDEN: SectionState = { show: false };
const shown = (note: string | null = null): SectionState => ({
  show: true,
  enabled: note === null,
  note,
});

const ORDER: readonly ElectionState[] = [
  'DRAFT',
  'KEY_CEREMONY',
  'OPEN',
  'CLOSED',
  'TALLYING',
  'CERTIFIED',
];
const atLeast = (state: ElectionState | null, min: ElectionState): boolean =>
  state !== null && ORDER.indexOf(state) >= ORDER.indexOf(min);

export const CHEAT_OFF_NOTE = 'Simulated cheating is off on this server.';
export const CHEAT_LIMIT_NOTE = `This election already has ${SIM_CHEAT.perElection} simulated cheats, the limit.`;
export const JOB_RUNNING_NOTE = 'The simulator is running a job; wait for it to finish.';
export const NO_SIM_NOTE = 'The simulator is not answering, so its buttons are off.';

export function electionSections(input: {
  state: ElectionState | null; // verified
  simAvailable: boolean;
  cheatAvailable: boolean;
  jobRunning: boolean;
  cheatsDone: number;
  countStarted: boolean; // verified record 5
}): { checks: SectionState; cheat: SectionState; count: SectionState; totals: SectionState } {
  const { state } = input;
  const checks = atLeast(state, 'OPEN') ? shown() : HIDDEN;

  let cheat: SectionState = HIDDEN;
  if ((state === 'OPEN' || state === 'CLOSED') && !input.countStarted) {
    if (!input.simAvailable) cheat = shown(NO_SIM_NOTE);
    else if (!input.cheatAvailable) cheat = shown(CHEAT_OFF_NOTE);
    else if (input.cheatsDone >= SIM_CHEAT.perElection) cheat = shown(CHEAT_LIMIT_NOTE);
    else if (input.jobRunning) cheat = shown(JOB_RUNNING_NOTE);
    else cheat = shown();
  }

  let count: SectionState = HIDDEN;
  if (atLeast(state, 'CLOSED')) {
    if (!input.simAvailable) count = shown(NO_SIM_NOTE);
    else if (input.jobRunning) count = shown(JOB_RUNNING_NOTE);
    else count = shown();
  }

  const totals = atLeast(state, 'TALLYING') || input.countStarted ? shown() : HIDDEN;
  return { checks, cheat, count, totals };
}
