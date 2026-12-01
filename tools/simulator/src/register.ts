// Simulate registration (DESIGN 5, 20; Phase 4a spec 7.3): simulated voters register in every
// county through the public API exactly as a person does on /register and /enroll, and the
// simulator, acting as that county's registrar, approves them. Voter k of a county is the DMV
// regular identity SIM_VOTER_IDENTITY_OFFSET + k (derived, never stored). The phases run
// breadth-first (apply all, approve all, wait, enroll all) so the state and federal sync loops
// batch the work. Every step is saved to sim-data right away, so pressing the button again tops
// up to the new target and resumes unfinished voters. Identity fields, status tokens, enrollment
// codes and passkey secrets never reach the log, the job view or the panel.
//
// A run that stops between a tier committing something and sim-data saving it is repaired on the
// next press: a creating request is sent at most once (tiers.ts `once`); a simulated application
// sim-data does not know (its answer was lost) is rejected as a duplicate in the registrar queue
// and that voter applies again; a passkey the county holds for a voter sim-data has none for is
// revoked through the registrar's recovery action and enrolled anew.
import { layoutOfCounty, simulatedVoterIdentity } from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationStatusViewSchema,
  IDENTITY_FIELDS,
  listCounties,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  SIM_MAX_VOTERS_PER_COUNTY,
  SIM_VOTER_IDENTITY_OFFSET,
  simVoterTarget,
  type ApplicationStatus,
  type CountyInfo,
  type IdentityInput,
  type JurisdictionsConfig,
  type SimRegisterCounty,
  type SimRegisterRequest,
  type SimRegisterResult,
} from '@vs/shared';
import { enrollWithCode, newAuthenticator, type ActorSession } from './actors.js';
import { forEachLimited, MAX_VOTER_FLOWS, type SimContext } from './context.js';
import { InterruptedError, SimJobError, sleep, throwIfAborted } from './errors.js';
import type { JobControl } from './jobs.js';
import { runSetup } from './setup.js';
import type { SimVoter, SimVoterStatus } from './store.js';
import { TierError } from './tiers.js';

const FINAL: ReadonlySet<SimVoterStatus> = new Set([
  'enrolled',
  'rejected',
  'pending_review',
  'failed',
]);
const FAILED: ReadonlySet<SimVoterStatus> = new Set(['rejected', 'pending_review', 'failed']);

/** The county's application status as the simulator records it ('approved' waits too). */
export function voterStatusOf(status: ApplicationStatus): SimVoterStatus {
  switch (status) {
    case 'submitted':
      return 'submitted';
    case 'approved':
    case 'pending_federal':
      return 'pending_federal';
    case 'registered':
      return 'registered';
    case 'rejected':
      return 'rejected';
    case 'pending_review':
      return 'pending_review';
  }
}

function plain(i: IdentityInput): IdentityInput {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = i[k];
  return out as unknown as IdentityInput;
}

/**
 * The licence numbers of every identity the simulator may use in a county (voters k = 0 .. 129).
 * An application with one of them is the simulator's, whether or not sim-data knows it (an answer
 * lost to a stop or a timeout). Computed in memory, never logged.
 */
export function simulatedLicences(cfg: JurisdictionsConfig, countyId: string): Set<string> {
  const layout = layoutOfCounty(cfg, countyId);
  const out = new Set<string>();
  for (let k = 0; k < SIM_MAX_VOTERS_PER_COUNTY; k++) {
    out.add(simulatedVoterIdentity(layout, countyId, k).licenceNumber);
  }
  return out;
}

/** Loads every county's voters from sim-data into the cache (an absent file is no voters). */
export async function loadVoters(sim: SimContext): Promise<void> {
  for (const county of listCounties(sim.cfg)) {
    const file = await sim.store.readVoters(county.id);
    sim.voters.set(county.id, file?.voters ?? []);
  }
}

interface Plan {
  county: CountyInfo;
  target: number;
  failedThisRun: number; // apply refused (no record kept)
}

/** A 4xx other than 401/408/429 is final for that voter; 5xx/429 leave it to the next press. */
function isFinalRefusal(error: TierError): boolean {
  const s = error.status;
  return (
    error.code === 'tier_error' && s !== null && s >= 400 && s < 500 && ![401, 408, 429].includes(s)
  );
}

export async function runRegister(
  sim: SimContext,
  control: JobControl,
  request: SimRegisterRequest,
): Promise<SimRegisterResult> {
  await runSetup(sim, control, { admin: false, registrars: true });
  await sim.store.ensureDirs();
  await loadVoters(sim);
  const signal = control.signal;

  const plans: Plan[] = listCounties(sim.cfg).map((county) => ({
    county,
    target: simVoterTarget(county.population, request),
    failedThisRun: 0,
  }));
  const votersOf = (countyId: string): SimVoter[] => {
    let list = sim.voters.get(countyId);
    if (list === undefined) {
      list = [];
      sim.voters.set(countyId, list);
    }
    return list;
  };
  const targeted = (p: Plan): SimVoter[] => votersOf(p.county.id).filter((v) => v.k < p.target);
  const total = plans.reduce((n, p) => n + p.target, 0);
  const doneCount = (): number =>
    plans.reduce(
      (n, p) => n + p.failedThisRun + targeted(p).filter((v) => FINAL.has(v.status)).length,
      0,
    );
  const report = (step: string): void => control.progress({ step, done: doneCount(), total });
  const save = (countyId: string): Promise<void> =>
    sim.store.writeVoters(countyId, votersOf(countyId));
  const update = async (
    countyId: string,
    voter: SimVoter,
    patch: Partial<Pick<SimVoter, 'status' | 'reason' | 'credential'>>,
  ): Promise<void> => {
    Object.assign(voter, patch, { updatedAt: sim.now().toISOString() });
    await save(countyId);
  };
  const registrar = (countyId: string): ActorSession => {
    const session = sim.registrars.get(countyId);
    if (session === undefined) {
      throw new SimJobError('setup_failed', `no registrar session for ${countyId}`);
    }
    return session;
  };

  /** Runs one voter's step; a final refusal marks the voter failed, a transient one leaves it. */
  const step = async (
    countyId: string,
    voter: SimVoter | null,
    fn: () => Promise<void>,
    onRefusedWithoutRecord?: () => void,
  ): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      if (error instanceof InterruptedError || !(error instanceof TierError)) throw error;
      if (error.code === 'tier_unreachable') throw error;
      if (!isFinalRefusal(error)) return;
      sim.log('warn', 'simulated voter step refused', {
        county: countyId,
        status: error.status,
        code: error.errorCode,
      });
      if (voter === null) onRefusedWithoutRecord?.();
      else await update(countyId, voter, { status: 'failed', reason: null, credential: null });
    }
  };

  /** Re-reads one application's status with its status token (as the /register page does). */
  const refresh = async (countyId: string, voter: SimVoter): Promise<void> => {
    const view = await sim.client.call(
      countyId,
      {
        method: 'GET',
        path: `/applications/${voter.applicationId}/status`,
        token: voter.statusToken,
        schema: ApplicationStatusViewSchema,
      },
      signal,
    );
    const status = voterStatusOf(view.status);
    if (status !== voter.status || view.reason !== voter.reason) {
      await update(countyId, voter, { status, reason: view.reason });
    }
  };

  // ---- 1. apply ----
  const applyTasks: { plan: Plan; k: number }[] = [];
  for (const plan of plans) {
    const have = new Set(votersOf(plan.county.id).map((v) => v.k));
    for (let k = 0; k < plan.target; k++) if (!have.has(k)) applyTasks.push({ plan, k });
  }
  let applied = 0;
  report(`Applying for ${applyTasks.length} simulated voters`);
  await forEachLimited(applyTasks, MAX_VOTER_FLOWS, async ({ plan, k }) => {
    throwIfAborted(signal);
    const countyId = plan.county.id;
    await step(
      countyId,
      null,
      async () => {
        const layout = layoutOfCounty(sim.cfg, countyId);
        const identity = plain(simulatedVoterIdentity(layout, countyId, k));
        const created = await sim.client.call(
          countyId,
          {
            method: 'POST',
            path: '/applications',
            body: { countyId, identity },
            schema: ApplicationCreatedSchema,
            once: true,
          },
          signal,
        );
        votersOf(countyId).push({
          k,
          identityIndex: SIM_VOTER_IDENTITY_OFFSET + k,
          applicationId: created.applicationId,
          statusToken: created.statusToken,
          status: 'submitted',
          reason: null,
          credential: null,
          updatedAt: sim.now().toISOString(),
        });
        await save(countyId);
      },
      () => {
        plan.failedThisRun += 1;
      },
    );
    applied += 1;
    report(`${plan.county.name}: applied ${applied} of ${applyTasks.length}`);
  });

  // ---- 2. approve, as the county's registrar ----
  const approveTasks = plans.flatMap((plan) =>
    targeted(plan)
      .filter((v) => v.status === 'submitted')
      .map((voter) => ({ plan, voter })),
  );
  let approved = 0;
  report(`Approving ${approveTasks.length} applications`);
  await forEachLimited(approveTasks, MAX_VOTER_FLOWS, async ({ plan, voter }) => {
    throwIfAborted(signal);
    const countyId = plan.county.id;
    await step(countyId, voter, async () => {
      try {
        const answer = await registrar(countyId).call(
          {
            method: 'POST',
            path: `/registrar/applications/${voter.applicationId}/approve`,
            body: {},
            schema: RegistrarActionResponseSchema,
          },
          signal,
        );
        // The answer's enrollment code is not kept: enrollment issues a fresh one.
        await update(countyId, voter, {
          status: voterStatusOf(answer.application.status),
          reason: answer.application.reason,
        });
      } catch (error) {
        // Already decided (e.g. a previous run approved it but stopped before saving).
        if (error instanceof TierError && error.status === 409) await refresh(countyId, voter);
        else throw error;
      }
    });
    approved += 1;
    report(`${plan.county.name}: approved ${approved} of ${approveTasks.length}`);
  });

  // ---- 2b. reject simulated applications sim-data does not know (their answer was lost) ----
  // They would otherwise stay in the registrar queue, look like a person's own to Approve
  // pending, and clash at the state with the same voter's new application. Approved ones have left
  // the submitted list by now, so what is left there is the orphans and people's own.
  report('Checking the registrar queues for lost applications');
  let orphans = 0;
  for (const plan of plans) {
    throwIfAborted(signal);
    const countyId = plan.county.id;
    const known = new Set(votersOf(countyId).map((v) => v.applicationId));
    const licences = simulatedLicences(sim.cfg, countyId);
    const queue = await registrar(countyId).call(
      { method: 'GET', path: '/registrar/queue', schema: RegistrarQueueSchema },
      signal,
    );
    for (const app of queue.submitted) {
      if (known.has(app.applicationId) || !licences.has(app.identity.licenceNumber)) continue;
      throwIfAborted(signal);
      try {
        await registrar(countyId).call(
          {
            method: 'POST',
            path: `/registrar/applications/${app.applicationId}/reject`,
            body: { reason: 'duplicate_application' },
            schema: RegistrarActionResponseSchema,
          },
          signal,
        );
        orphans += 1;
      } catch (error) {
        if (!(error instanceof TierError) || error.code === 'tier_unreachable') throw error;
        sim.log('warn', 'lost simulated application not rejected', {
          county: countyId,
          status: error.status,
          code: error.errorCode,
        });
      }
    }
  }
  if (orphans > 0) sim.log('info', 'lost simulated applications rejected', { count: orphans });

  // ---- 3. wait for the state and federal checks ----
  const deadline = Date.now() + sim.registeredTimeoutMs;
  for (;;) {
    throwIfAborted(signal);
    const waiting = plans.flatMap((plan) =>
      targeted(plan)
        .filter((v) => v.status === 'pending_federal')
        .map((voter) => ({ plan, voter })),
    );
    if (waiting.length === 0) break;
    const first = waiting[0] as { plan: Plan };
    const inFirst = waiting.filter((w) => w.plan === first.plan).length;
    report(
      waiting.length === inFirst
        ? `${first.plan.county.name}: waiting for ${inFirst} registrations`
        : `Waiting for ${waiting.length} registrations (${first.plan.county.name}: ${inFirst})`,
    );
    await forEachLimited(waiting, MAX_VOTER_FLOWS, async ({ plan, voter }) => {
      throwIfAborted(signal);
      await step(plan.county.id, voter, () => refresh(plan.county.id, voter));
    });
    const still = waiting.filter((w) => w.voter.status === 'pending_federal').length;
    if (still === 0 || Date.now() >= deadline) break;
    await sleep(sim.pollIntervalMs, signal);
  }

  // ---- 4. enroll each registered voter's passkey with a fresh enrollment code ----
  const enrollTasks = plans.flatMap((plan) =>
    targeted(plan)
      .filter((v) => v.status === 'registered')
      .map((voter) => ({ plan, voter })),
  );
  let enrolled = 0;
  report(`Enrolling ${enrollTasks.length} passkeys`);
  await forEachLimited(enrollTasks, MAX_VOTER_FLOWS, async ({ plan, voter }) => {
    throwIfAborted(signal);
    const countyId = plan.county.id;
    await step(countyId, voter, async () => {
      let answer;
      try {
        answer = await registrar(countyId).call(
          {
            method: 'POST',
            path: `/registrar/applications/${voter.applicationId}/enrollment-code`,
            body: {},
            schema: RegistrarActionResponseSchema,
          },
          signal,
        );
      } catch (error) {
        if (!(error instanceof TierError)) throw error;
        // No longer registered (e.g. held for review since): record what the county says.
        if (error.errorCode === 'not_registered') {
          await refresh(countyId, voter);
          return;
        }
        if (error.errorCode !== 'already_enrolled') throw error;
        // The county holds a passkey sim-data has none for: an earlier run enrolled it but
        // stopped before saving it. As the registrar, revoke it and issue a recovery code.
        answer = await registrar(countyId).call(
          {
            method: 'POST',
            path: `/registrar/applications/${voter.applicationId}/recovery`,
            body: { identityReverified: true },
            schema: RegistrarActionResponseSchema,
            once: true,
          },
          signal,
        );
      }
      if (answer.enrollmentCode === null) {
        // Registered no longer (recovery gives a held voter no code): record what it is now.
        if (answer.application.status !== 'registered') {
          await update(countyId, voter, {
            status: voterStatusOf(answer.application.status),
            reason: answer.application.reason,
          });
          return;
        }
        throw new TierError('tier_error', countyId, 200, 'no_code');
      }
      const code = answer.enrollmentCode.code;
      const va = newAuthenticator(sim.web);
      await enrollWithCode(sim.client, countyId, va, code, signal);
      const [credential] = va.exportCredentials();
      if (credential === undefined) throw new Error('the authenticator holds no credential');
      await update(countyId, voter, { status: 'enrolled', reason: null, credential });
    });
    enrolled += 1;
    report(`${plan.county.name}: enrolled ${enrolled} of ${enrollTasks.length}`);
  });

  await sim.store.flush();
  const counties = plans.map((plan): SimRegisterCounty => {
    const mine = targeted(plan);
    return {
      countyId: plan.county.id,
      target: plan.target,
      enrolled: votersOf(plan.county.id).filter((v) => v.status === 'enrolled').length,
      waiting: mine.filter((v) => !FINAL.has(v.status)).length,
      failed: plan.failedThisRun + mine.filter((v) => FAILED.has(v.status)).length,
    };
  });
  report('Registration done');
  sim.log('info', 'simulated registration finished', {
    counties: counties.length,
    enrolled: counties.reduce((n, c) => n + c.enrolled, 0),
    waiting: counties.reduce((n, c) => n + c.waiting, 0),
    failed: counties.reduce((n, c) => n + c.failed, 0),
  });
  return { kind: 'register', counties };
}
