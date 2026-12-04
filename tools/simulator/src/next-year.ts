// Start next year (DESIGN 5, 7, 20; Phase 5a spec 7.6): the simulator, as the federal election
// admin, moves the whole demo to the next year. Federal refuses while any election is OPEN, so the
// job first closes every election federal lists as OPEN (each detail verified against the pinned
// key before it is closed), then asks federal once to sign the year record (POST /demo-year), then
// waits until every state and county reports the new year with that record verifying under the
// PINNED federal key (a follower still behind when followTimeoutMs runs out is not a failure: its
// follow loop catches up). From then on every registration of an earlier year no longer counts:
// voters register again for the new year. Logs carry years and counts only.
import { verifyDemoYearRecord } from '@vs/crypto/election';
import {
  DemoYearStatusSchema,
  ElectionDetailSchema,
  ElectionListSchema,
  listTiers,
  type DemoYearStatus,
  type SimNextYearRequest,
  type SimNextYearResult,
} from '@vs/shared';
import type { SimContext } from './context.js';
import { refreshYear } from './demo-year.js';
import {
  InterruptedError,
  SimJobError,
  sleep,
  throwIfAborted,
  type SimErrorCode,
} from './errors.js';
import type { JobControl } from './jobs.js';
import { runSetup } from './setup.js';
import { TierError } from './tiers.js';
import { federalElectionState } from './vote.js';

const STEPS = 5;

/** Federal's refusals of POST /demo-year that end the job with the same code. */
const FEDERAL_REFUSALS: ReadonlySet<string> = new Set([
  'election_open',
  'demo_year_not_next',
  'demo_year_limit',
  'demo_year_disabled',
]);

/**
 * Whether one follower's /demo-year shows it reached `year` with a record for `year` that verifies
 * under the pinned federal key (its unsigned currentYear alone is not enough).
 */
export function followerReachedYear(
  tierId: string,
  status: DemoYearStatus,
  year: number,
  federalPublicKey: string | null,
): boolean {
  if (federalPublicKey === null) return false;
  if (status.tier !== tierId || status.currentYear < year) return false;
  return status.records.some((signed) => {
    if (signed.record.year !== year) return false;
    return verifyDemoYearRecord(signed, federalPublicKey).ok;
  });
}

export async function runNextYear(
  sim: SimContext,
  control: JobControl,
  request: SimNextYearRequest,
): Promise<SimNextYearResult> {
  const signal = control.signal;
  let step = 0;
  const advance = (text: string): void => {
    step += 1;
    control.progress({ step: text, done: step - 1, total: STEPS });
  };

  // 1. sign in as the federal election admin
  advance('Signing in as the federal election admin');
  await runSetup(sim, control, { admin: true, registrars: false });
  const admin = sim.admin;
  if (admin === null) throw new SimJobError('setup_failed', 'no federal admin session');

  // 2. the current year (federal's, verified); the request must name the next one
  throwIfAborted(signal);
  advance("Reading and verifying federal's demo year");
  const current = await refreshYear(sim, signal);
  if (!current.enabled) {
    throw new SimJobError(
      'demo_year_disabled',
      'Start next year is a demo feature; DEMO_YEAR_ENABLED is off on this server',
    );
  }
  if (request.year !== current.current + 1) {
    throw new SimJobError(
      'demo_year_not_next',
      `the demo is already in ${current.current}; the next year is ${current.current + 1}`,
    );
  }

  // 3. close every election federal lists as OPEN (verified first)
  throwIfAborted(signal);
  advance('Closing the open elections');
  const federal = sim.cfg.federal.id;
  const list = await sim.client.call(
    federal,
    { method: 'GET', path: '/elections', schema: ElectionListSchema },
    signal,
  );
  let closedElections = 0;
  for (const summary of list.elections) {
    if (summary.state !== 'OPEN') continue;
    throwIfAborted(signal);
    // Federal's unsigned list is a hint: its signed records must say OPEN too.
    if ((await federalElectionState(sim, summary.electionId, signal)) !== 'OPEN') continue;
    try {
      await admin.call(
        {
          method: 'POST',
          path: `/elections/${summary.electionId}/close`,
          body: { confirm: true },
          schema: ElectionDetailSchema,
          once: true,
        },
        signal,
      );
      closedElections += 1;
      sim.log('info', 'election closed for the next year', { electionId: summary.electionId });
    } catch (error) {
      if (error instanceof InterruptedError || !(error instanceof TierError)) throw error;
      // Closed by someone else meanwhile: federal's own check below decides.
      if (error.status !== 409) throw error;
    }
  }

  // 4. federal signs the year record (sent once)
  throwIfAborted(signal);
  advance(`Starting ${request.year}`);
  try {
    await admin.call(
      {
        method: 'POST',
        path: '/demo-year',
        body: { year: request.year, confirm: true },
        schema: DemoYearStatusSchema,
        once: true,
      },
      signal,
    );
  } catch (error) {
    if (
      error instanceof TierError &&
      error.status === 409 &&
      error.errorCode !== null &&
      FEDERAL_REFUSALS.has(error.errorCode)
    ) {
      throw new SimJobError(error.errorCode as SimErrorCode, `federal refused: ${error.errorCode}`);
    }
    throw error;
  }
  sim.log('info', 'demo year started', { year: request.year, closedElections });

  // 5. every state and county reaches the year (a timeout is not a failure)
  advance(`Waiting for the states and counties to reach ${request.year}`);
  const followers = listTiers(sim.cfg).filter((t) => t.kind !== 'federal');
  const reached = new Set<string>();
  const deadline = Date.now() + sim.followTimeoutMs;
  for (;;) {
    throwIfAborted(signal);
    await Promise.all(
      followers
        .filter((t) => !reached.has(t.id))
        .map(async (t) => {
          try {
            const status = await sim.client.call(
              t.id,
              { method: 'GET', path: '/demo-year', schema: DemoYearStatusSchema },
              signal,
            );
            if (followerReachedYear(t.id, status, request.year, sim.cfg.federal.publicKey)) {
              reached.add(t.id);
            }
          } catch (error) {
            if (!(error instanceof TierError)) throw error;
            // unreachable or not synced yet: asked again
          }
        }),
    );
    control.progress({
      step: `Waiting for the states and counties to reach ${request.year} (${reached.size} of ${followers.length})`,
    });
    if (reached.size === followers.length || Date.now() >= deadline) break;
    await sleep(sim.pollIntervalMs, signal);
  }

  // 6. the simulator's own year
  try {
    await refreshYear(sim, signal);
  } catch (error) {
    if (!(error instanceof TierError)) throw error;
    sim.log('warn', 'demo year not read after the switch', { code: error.errorCode ?? error.code });
  }
  control.progress({ done: STEPS, total: STEPS });
  sim.log('info', 'demo year reached by the followers', {
    year: request.year,
    followersCurrent: reached.size,
    followers: followers.length,
  });
  return {
    kind: 'next_year',
    year: request.year,
    closedElections,
    followers: { current: reached.size, total: followers.length },
  };
}
