// Simulate cheating (DESIGN 11, 20; Phase 5b spec 8.4; THREAT_MODEL S01-S03, S14, S23): on a
// simulator election that is OPEN or CLOSED (before the count), the demo's insider writes straight
// into one tier's database, as a dishonest insider with the database owner's rights and the
// server's signing key would. A county stuffs ballots (`stuff`) or tosses them (`toss`); a state
// edits stored ballots of one of its counties (`edit`). The write itself is the demo process's
// in-memory cheat callback (tools/demo cheat.ts demoCheats): the simulator holds no database code.
// The point is detection: the reconcilers and the stored-ballot sweep report it, the website's
// cheating flags show it, and the two-of-three count basis ignores the odd database, so the
// cheating never changes the result.
//
// Each cheat is recorded in sim-data/cheats/<electionId>.json so the election page can show what
// was done. Logs carry ids and counts only: never the election's name or a team name.
import { randomUUID } from 'node:crypto';
import { stateOfCounty, type SimCheatRequest, type SimCheatResult } from '@vs/shared';
import { CheatError, type CheatErrorCode, type SimContext } from './context.js';
import { SimJobError, throwIfAborted } from './errors.js';
import type { JobControl } from './jobs.js';
import type { SimCheatEntry } from './store.js';
import { federalElectionState } from './vote.js';

export const CHEAT_STEPS = 4;

/** The job's text for each CheatError code (never the callback's own message). */
export function cheatFailureText(code: CheatErrorCode): string {
  switch (code) {
    case 'too_late':
      return 'the count has started at that tier';
    case 'no_ballots':
      return 'that database holds no ballots of this county to change';
    case 'busy':
      return 'the database was busy; try again';
    default:
      return 'the database write failed';
  }
}

/** The database a cheat writes: the county itself (stuff, toss) or its state (edit). */
export function cheatTierOf(
  sim: Pick<SimContext, 'cfg'>,
  request: Pick<SimCheatRequest, 'method' | 'countyId'>,
): string {
  return request.method === 'edit' ? stateOfCounty(sim.cfg, request.countyId) : request.countyId;
}

/**
 * The cheat job. The route checked the request (a simulator election, a configured county, a team
 * of the election, a callback, the per-election cap and the limits) before it started.
 */
export async function runCheat(
  sim: SimContext,
  control: JobControl,
  request: SimCheatRequest,
  clientTag: string,
): Promise<SimCheatResult> {
  const signal = control.signal;
  const { electionId, method, countyId, optionId, count } = request;
  control.election(electionId);
  let step = 0;
  const advance = (text: string): void => {
    step += 1;
    control.progress({ step: text, done: step - 1, total: CHEAT_STEPS });
  };

  // 1. federal's signed records, verified against the pinned key, as the browser does
  advance('Checking the election');
  const state = await federalElectionState(sim, electionId, signal);
  if (state === null) {
    throw new SimJobError('tier_error', `federal's records of ${electionId} do not verify`);
  }
  if (state !== 'OPEN' && state !== 'CLOSED') {
    throw new SimJobError(
      'cheat_too_late',
      'the count has started; cheating is possible only before it',
    );
  }

  // 2. the insider's write
  throwIfAborted(signal);
  const tierId = cheatTierOf(sim, request);
  advance(`Writing into ${tierId}'s database as a dishonest insider`);
  const callback = sim.cheat;
  if (callback === null) {
    throw new SimJobError('cheat_failed', 'simulated cheating is not available here');
  }
  let outcome;
  try {
    outcome = await callback.run({ method, electionId, countyId, tierId, count, optionId });
  } catch (error) {
    // Never the original message: a database error may quote a URL or a value.
    const code = error instanceof CheatError ? error.code : 'failed';
    sim.log('warn', 'cheat failed', { electionId, method, tierId, countyId, code });
    throw new SimJobError('cheat_failed', cheatFailureText(code));
  }

  // 3. what was done, for the election page
  advance('Recording what was done');
  const entry: SimCheatEntry = {
    id: randomUUID(),
    method,
    tierId: outcome.tierId,
    countyId: outcome.countyId,
    optionId,
    requested: count,
    affected: outcome.affected,
    at: sim.now().toISOString(),
    clientTag,
  };
  sim.cheats.set(electionId, await sim.store.appendCheat(electionId, entry));

  // 4. the result
  advance('Done');
  control.progress({ done: CHEAT_STEPS, total: CHEAT_STEPS });
  sim.log('info', 'cheat done', {
    electionId,
    method,
    tierId: outcome.tierId,
    countyId: outcome.countyId,
    requested: count,
    affected: outcome.affected,
    clientTag,
  });
  return {
    kind: 'cheat',
    electionId,
    method,
    tierId: outcome.tierId,
    countyId: outcome.countyId,
    optionId,
    requested: count,
    affected: outcome.affected,
  };
}
