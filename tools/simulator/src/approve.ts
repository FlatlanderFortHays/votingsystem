// Approve pending registrations (DESIGN 20; Phase 4a spec 7.6): as each county's registrar,
// approve every submitted application the simulator did not create (Patrick's own, from
// /register), wait for the state and federal checks, then issue an enrollment code for every such
// registered applicant without a passkey or an unexpired code, so he can enroll a real passkey on
// /enroll. Those codes are held in memory only until they expire: never in sim-data, never
// logged, never in the status (only their count). sim-data/issued-codes.json records only which
// applications got one and until when, so after a restart (the memory is gone, the county still
// reports the code active) the next run replaces exactly those codes (review F7), never one a human
// registrar issued. Each goes to its applicant's own browser through
// POST /sim/my-code, after the county confirmed the applicant's status token (hosting spec 4.3). An application with a simulated voter's
// identity is the simulator's own even when sim-data does not know it (an answer lost to a stop or
// a timeout): it is left alone here, and Simulate registration rejects it as a duplicate. Known
// limit: only what the registrar queue shows (100 submitted, 50 recent).
import {
  listCounties,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  type RegistrarApplication,
  type RegistrarQueue,
  type SimApprovedApplication,
  type SimApprovePendingResult,
} from '@vs/shared';
import type { ActorSession } from './actors.js';
import type { SimContext } from './context.js';
import { SimJobError, sleep, throwIfAborted } from './errors.js';
import type { JobControl } from './jobs.js';
import { loadVoters, simulatedLicences } from './register.js';
import { runSetup } from './setup.js';
import { SIM_ISSUED_CODES_FORMAT, SIM_ISSUED_CODES_MAX, SimDataError } from './store.js';
import { TierError } from './tiers.js';

const MAX_APPROVED = 1000;

/** The unexpired entries of sim-data/issued-codes.json by application id (expiry in ms). A file
 *  that cannot be read counts as empty (then nothing is replaced: the behaviour before F7). */
async function readIssued(
  sim: SimContext,
  nowMs: number,
): Promise<Map<string, { countyId: string; expiresMs: number }>> {
  const out = new Map<string, { countyId: string; expiresMs: number }>();
  try {
    const file = await sim.store.readIssuedCodes();
    for (const e of file?.codes ?? []) {
      const expiresMs = Date.parse(e.expiresAt);
      if (expiresMs > nowMs) out.set(e.applicationId, { countyId: e.countyId, expiresMs });
    }
  } catch (error) {
    if (!(error instanceof SimDataError)) throw error;
    sim.log('warn', 'sim-data could not be read', { code: error.code });
  }
  return out;
}

/** Drops expired manual codes (called whenever the status is read or a code is asked for). */
export function pruneManualCodes(sim: SimContext): void {
  const now = sim.now().getTime();
  for (const [id, entry] of sim.manualCodes) {
    if (Date.parse(entry.expiresAt) <= now) sim.manualCodes.delete(id);
  }
}

export async function runApprovePending(
  sim: SimContext,
  control: JobControl,
): Promise<SimApprovePendingResult> {
  await runSetup(sim, control, { admin: false, registrars: true });
  await loadVoters(sim);
  const signal = control.signal;
  const counties = listCounties(sim.cfg);
  const registrar = (countyId: string): ActorSession => {
    const s = sim.registrars.get(countyId);
    if (s === undefined) {
      throw new SimJobError('setup_failed', `no registrar session for ${countyId}`);
    }
    return s;
  };
  const simulatedIds = new Set(
    [...sim.voters.values()].flatMap((list) => list.map((v) => v.applicationId)),
  );
  const queueOf = (countyId: string): Promise<RegistrarQueue> =>
    registrar(countyId).call(
      { method: 'GET', path: '/registrar/queue', schema: RegistrarQueueSchema },
      signal,
    );
  const licencesByCounty = new Map(counties.map((c) => [c.id, simulatedLicences(sim.cfg, c.id)]));
  /** A person's own application: neither in sim-data nor with a simulated voter's identity. */
  const own = (a: RegistrarApplication): boolean =>
    !simulatedIds.has(a.applicationId) &&
    licencesByCounty.get(a.countyId)?.has(a.identity.licenceNumber) !== true;
  const visible = (q: RegistrarQueue): RegistrarApplication[] =>
    [...q.submitted, ...q.recent].filter(own);

  const approved = new Map<string, SimApprovedApplication>(); // by application id
  let codesIssued = 0;
  const issued = await readIssued(sim, sim.now().getTime());
  const saveIssued = async (): Promise<void> => {
    const nowMs = sim.now().getTime();
    const codes = [...issued]
      .filter(([, e]) => e.expiresMs > nowMs)
      .sort((a, b) => b[1].expiresMs - a[1].expiresMs)
      .slice(0, SIM_ISSUED_CODES_MAX)
      .map(([applicationId, e]) => ({
        countyId: e.countyId,
        applicationId,
        expiresAt: new Date(e.expiresMs).toISOString(),
      }));
    try {
      await sim.store.writeIssuedCodes({ format: SIM_ISSUED_CODES_FORMAT, codes });
    } catch {
      // Only a later restart would miss it (the code is then replaced 15 minutes later).
      sim.log('warn', 'sim-data file not written', { code: 'write_failed' });
    }
  };
  const keepCode = async (
    countyId: string,
    applicationId: string,
    code: { code: string; expiresAt: string },
  ): Promise<void> => {
    sim.manualCodes.set(applicationId, {
      countyId,
      applicationId,
      code: code.code,
      expiresAt: code.expiresAt,
    });
    issued.set(applicationId, { countyId, expiresMs: Date.parse(code.expiresAt) });
    codesIssued += 1;
    await saveIssued();
  };

  // ---- 1. approve every non-simulated submitted application ----
  control.progress({ step: 'Reading the registrar queues', done: 0, total: counties.length * 2 });
  let done = 0;
  for (const county of counties) {
    throwIfAborted(signal);
    const queue = await queueOf(county.id);
    const pending = queue.submitted.filter(own);
    for (const app of pending) {
      if (approved.size >= MAX_APPROVED) break;
      throwIfAborted(signal);
      control.progress({ step: `${county.name}: approving ${pending.length} applications` });
      try {
        const answer = await registrar(county.id).call(
          {
            method: 'POST',
            path: `/registrar/applications/${app.applicationId}/approve`,
            body: {},
            schema: RegistrarActionResponseSchema,
          },
          signal,
        );
        approved.set(app.applicationId, {
          countyId: county.id,
          applicationId: app.applicationId,
          status: answer.application.status,
          reason: answer.application.reason,
        });
        // A voter registered at once gets the code with the approval: hold it for the applicant.
        if (answer.enrollmentCode !== null) {
          await keepCode(county.id, app.applicationId, answer.enrollmentCode);
        }
      } catch (error) {
        if (!(error instanceof TierError) || error.code === 'tier_unreachable') throw error;
        // Someone else decided it meanwhile, or the state is down (it stays submitted).
        sim.log('warn', 'approve refused', {
          county: county.id,
          status: error.status,
          code: error.errorCode,
        });
      }
    }
    done += 1;
    control.progress({ done });
  }

  // ---- 2. wait until none of them is still approved / pending_federal ----
  const deadline = Date.now() + sim.registeredTimeoutMs;
  const waitingIn = (): Set<string> =>
    new Set(
      [...approved.values()]
        .filter((a) => a.status === 'approved' || a.status === 'pending_federal')
        .map((a) => a.countyId),
    );
  for (let waitCounties = waitingIn(); waitCounties.size > 0; waitCounties = waitingIn()) {
    throwIfAborted(signal);
    control.progress({
      step: `Waiting for the state and federal checks in ${waitCounties.size} counties`,
    });
    for (const countyId of waitCounties) {
      const queue = await queueOf(countyId);
      for (const app of visible(queue)) {
        const entry = approved.get(app.applicationId);
        if (entry !== undefined) {
          entry.status = app.status;
          entry.reason = app.reason;
        }
      }
    }
    if (waitingIn().size === 0 || Date.now() >= deadline) break;
    await sleep(sim.pollIntervalMs, signal);
  }

  // ---- 3. an enrollment code for every registered non-simulated applicant without a passkey ----
  for (const county of counties) {
    throwIfAborted(signal);
    control.progress({ step: `${county.name}: issuing enrollment codes` });
    const queue = await queueOf(county.id);
    const nowMs = sim.now().getTime();
    for (const app of visible(queue)) {
      const entry = approved.get(app.applicationId);
      if (entry !== undefined) {
        entry.status = app.status;
        entry.reason = app.reason;
      }
      if (app.status !== 'registered' || app.enrollment.activePasskeys !== 0) continue;
      const active = app.enrollment.activeCodeExpiresAt;
      if (active !== null && Date.parse(active) > nowMs) {
        const activeMs = Date.parse(active);
        // A code we hold that is no longer the active one was replaced by someone else.
        const held = sim.manualCodes.get(app.applicationId);
        if (held !== undefined && Date.parse(held.expiresAt) !== activeMs) {
          sim.manualCodes.delete(app.applicationId);
        }
        // Still held: the applicant gets it through my-code. Not ours (a human registrar's): leave
        // it. Ours but no longer in memory (a restart): replace it, or nobody could ever use it.
        const ours = issued.get(app.applicationId)?.expiresMs === activeMs;
        if (sim.manualCodes.has(app.applicationId) || !ours) continue;
      }
      try {
        const answer = await registrar(county.id).call(
          {
            method: 'POST',
            path: `/registrar/applications/${app.applicationId}/enrollment-code`,
            body: {},
            schema: RegistrarActionResponseSchema,
          },
          signal,
        );
        if (answer.enrollmentCode !== null) {
          await keepCode(county.id, app.applicationId, answer.enrollmentCode);
        }
      } catch (error) {
        if (!(error instanceof TierError) || error.code === 'tier_unreachable') throw error;
        sim.log('warn', 'enrollment code refused', {
          county: county.id,
          status: error.status,
          code: error.errorCode,
        });
      }
    }
    done += 1;
    control.progress({ done });
  }

  pruneManualCodes(sim);
  sim.log('info', 'approve pending finished', { approved: approved.size, codesIssued });
  return { kind: 'approve_pending', approved: [...approved.values()], codesIssued };
}
