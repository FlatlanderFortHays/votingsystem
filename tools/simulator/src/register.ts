// Simulate registration (DESIGN 5, 20; Phase 4a spec 7.3; Phase 5a spec 7.4): simulated voters
// register in every county through the public API exactly as a person does in the voting wizard,
// and the simulator, acting as that county's registrar, approves them. Voter k of a county is the
// DMV regular identity SIM_VOTER_IDENTITY_OFFSET + k (derived, never stored).
//
// Registration is per year (Phase 5a): the run registers every targeted voter for the demo's
// current year Y (federal's, verified, read at the start). A voter who already has a login passkey
// but no registration for Y RENEWS: the same identity applies for Y and is approved, and the county
// links the new registration to the voter's existing account, so the same passkey signs in and no
// enrollment code is needed. A voter without a passkey goes through the whole flow (apply, approve,
// code, enroll, or resume). A 503 year_not_current (a tier has not applied federal's year record
// yet) is retried every pollIntervalMs until registeredTimeoutMs; a 409 registration_year_passed
// (the demo moved on during the run) fails the job with year_changed.
//
// The phases run breadth-first (apply all, approve all, wait, enroll all) so the state and federal
// sync loops batch the work. Every step is saved to sim-data right away, so pressing the button
// again tops up to the new target and resumes unfinished voters. Identity fields, status tokens,
// enrollment codes and passkey secrets never reach the log, the job view or the panel.
//
// A run that stops between a tier committing something and sim-data saving it is repaired on the
// next press: a creating request is sent at most once (tiers.ts `once`); a simulated application
// sim-data does not know (its answer was lost) is rejected as a duplicate in the registrar queue
// and that voter applies again; a passkey the county holds for a voter sim-data has none for is
// revoked through the registrar's recovery action and enrolled anew.
//
// The enrollment passphrase (DESIGN 5, 6, 20): a person chooses a passphrase and the browser derives
// a key from it; a simulated voter has none. SIMULATION SHORTCUT: each voter gets a random 32-byte
// seed (sim-data, a secret, never logged) whose Ed25519 public key it registers with every
// application, claiming the website's KDF parameters and a random salt (no KDF runs), and it signs
// the county's enrollment challenge with that seed exactly as the website does: the county cannot
// tell. The registrar calls opt in to 16-character codes (acceptLongCodes), as the new site does.
import { bytesToB64u, b64uToBytes, ed25519PublicKey, randomBytes } from '@vs/crypto/ledger';
import { layoutOfCounty, simulatedVoterIdentity } from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationStatusViewSchema,
  IDENTITY_FIELDS,
  listCounties,
  PASSPHRASE_KDF,
  PASSPHRASE_SALT_BYTES,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  SIM_MAX_VOTERS_PER_COUNTY,
  SIM_VOTER_IDENTITY_OFFSET,
  simVoterTarget,
  type ApplicationReason,
  type ApplicationStatus,
  type CountyInfo,
  type IdentityInput,
  type JurisdictionsConfig,
  type PassphraseKey,
  type SimRegisterCountyV5,
  type SimRegisterRequest,
  type SimRegisterResultV5,
} from '@vs/shared';
import { enrollWithCode, newAuthenticator, type ActorSession } from './actors.js';
import { forEachLimited, MAX_VOTER_FLOWS, type SimContext } from './context.js';
import { refreshYear } from './demo-year.js';
import { InterruptedError, SimJobError, sleep, throwIfAborted } from './errors.js';
import type { JobControl } from './jobs.js';
import { runSetup } from './setup.js';
import {
  putRegistration,
  registrationFor,
  type SimRegistration,
  type SimRegistrationStatus,
  type SimVoter,
} from './store.js';
import { TierError } from './tiers.js';

/** The registrar bodies with the new site's opt-in to 16-character codes. */
const CODE_BODY = { acceptLongCodes: true } as const;
const RECOVERY_BODY = { identityReverified: true, acceptLongCodes: true } as const;

/** A fresh passphrase seed (simulation shortcut: random, not derived from a passphrase). */
export function newPassphraseSeed(): string {
  return bytesToB64u(randomBytes(32));
}

/**
 * The application's passphrase key for a seed: its public key, the website's KDF parameters and a
 * fresh random salt (claimed only: the county cannot check them, and no KDF runs here).
 */
export function simPassphraseKey(seed: string): PassphraseKey {
  const secret = b64uToBytes(seed);
  try {
    return {
      publicKey: bytesToB64u(ed25519PublicKey(secret)),
      kdf: { ...PASSPHRASE_KDF, salt: bytesToB64u(randomBytes(PASSPHRASE_SALT_BYTES)) },
    };
  } finally {
    secret.fill(0);
  }
}

/** A registration that needs nothing more from this run (besides 'registered' + a passkey). */
const FAILED: ReadonlySet<SimRegistrationStatus> = new Set([
  'rejected',
  'pending_review',
  'failed',
]);

/** The county's application status as the simulator records it ('approved' waits too). */
export function voterStatusOf(status: ApplicationStatus): SimRegistrationStatus {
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

/**
 * Whether a voter is registered for `year` and (unless `needPasskey` is false) has a login passkey:
 * with both, it can vote in a `year` election.
 */
export function registeredFor(voter: SimVoter, year: number, needPasskey = true): boolean {
  return (
    (!needPasskey || voter.credential !== null) &&
    registrationFor(voter, year)?.status === 'registered'
  );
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

function yearChanged(): SimJobError {
  return new SimJobError(
    'year_changed',
    'the demo moved to another year during registration; press Simulate registration again',
  );
}

export async function runRegister(
  sim: SimContext,
  control: JobControl,
  request: SimRegisterRequest,
): Promise<SimRegisterResultV5> {
  await runSetup(sim, control, { admin: false, registrars: true });
  const signal = control.signal;
  control.progress({ step: "Reading and verifying federal's demo year" });
  const year = (await refreshYear(sim, signal)).current;
  await sim.store.ensureDirs();
  await loadVoters(sim);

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
  const regOf = (voter: SimVoter): SimRegistration | null => registrationFor(voter, year);
  const isFinal = (voter: SimVoter): boolean => {
    const reg = regOf(voter);
    if (reg === null) return false;
    if (FAILED.has(reg.status)) return true;
    return reg.status === 'registered' && voter.credential !== null;
  };
  const targeted = (p: Plan): SimVoter[] => votersOf(p.county.id).filter((v) => v.k < p.target);
  // Renewals: voters with a passkey who were not registered for `year` when the run started.
  const renewing = new Set<SimVoter>();
  for (const plan of plans) {
    for (const v of targeted(plan)) {
      if (v.credential !== null && regOf(v)?.status !== 'registered') renewing.add(v);
    }
  }
  const total = plans.reduce((n, p) => n + p.target, 0);
  const doneCount = (): number =>
    plans.reduce((n, p) => n + p.failedThisRun + targeted(p).filter(isFinal).length, 0);
  const report = (step: string): void => control.progress({ step, done: doneCount(), total });
  const save = (countyId: string): Promise<void> =>
    sim.store.writeVoters(countyId, votersOf(countyId));
  const update = async (
    countyId: string,
    reg: SimRegistration,
    patch: Partial<Pick<SimRegistration, 'status' | 'reason'>>,
  ): Promise<void> => {
    Object.assign(reg, patch, { updatedAt: sim.now().toISOString() });
    await save(countyId);
  };
  const registrar = (countyId: string): ActorSession => {
    const session = sim.registrars.get(countyId);
    if (session === undefined) {
      throw new SimJobError('setup_failed', `no registrar session for ${countyId}`);
    }
    return session;
  };

  /**
   * `fn` again while a tier answers 503 year_not_current (it has not applied federal's year record
   * yet; nothing was created), every pollIntervalMs until registeredTimeoutMs. A 409
   * registration_year_passed is year_changed.
   */
  const yearRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    const deadline = Date.now() + sim.registeredTimeoutMs;
    for (;;) {
      try {
        return await fn();
      } catch (error) {
        if (error instanceof TierError && error.errorCode === 'registration_year_passed') {
          throw yearChanged();
        }
        const notYet =
          error instanceof TierError &&
          error.status === 503 &&
          error.errorCode === 'year_not_current';
        if (!notYet || Date.now() >= deadline) throw error;
      }
      await sleep(sim.pollIntervalMs, signal);
    }
  };

  /** Runs one voter's step; a final refusal marks it failed, a transient one leaves it. */
  const step = async (
    countyId: string,
    reg: SimRegistration | null,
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
      if (reg === null) onRefusedWithoutRecord?.();
      else await update(countyId, reg, { status: 'failed', reason: null });
    }
  };

  /** Re-reads one application's status with its status token (as the wizard page does). */
  const refresh = async (countyId: string, reg: SimRegistration): Promise<void> => {
    const view = await sim.client.call(
      countyId,
      {
        method: 'GET',
        path: `/applications/${reg.applicationId}/status`,
        token: reg.statusToken,
        schema: ApplicationStatusViewSchema,
      },
      signal,
    );
    const status = voterStatusOf(view.status);
    if (status !== reg.status || view.reason !== reg.reason) {
      await update(countyId, reg, { status, reason: view.reason });
    }
  };

  /** A passed-year rejection: the demo moved on during the run. */
  const checkYearPassed = (reason: ApplicationReason | null): void => {
    if (reason === 'registration_year_passed') throw yearChanged();
  };

  // ---- 1. apply for `year` (a new voter, or a renewal: same identity, same account) ----
  const applyTasks: { plan: Plan; k: number; voter: SimVoter | null }[] = [];
  for (const plan of plans) {
    const byK = new Map(votersOf(plan.county.id).map((v) => [v.k, v]));
    for (let k = 0; k < plan.target; k++) {
      const voter = byK.get(k) ?? null;
      if (voter === null || regOf(voter) === null) applyTasks.push({ plan, k, voter });
    }
  }
  let applied = 0;
  report(`Applying for ${applyTasks.length} simulated voters (${year})`);
  await forEachLimited(applyTasks, MAX_VOTER_FLOWS, async ({ plan, k, voter }) => {
    throwIfAborted(signal);
    const countyId = plan.county.id;
    await step(
      countyId,
      null,
      async () => {
        const layout = layoutOfCounty(sim.cfg, countyId);
        const identity = plain(simulatedVoterIdentity(layout, countyId, k));
        // A voter keeps its seed from year to year; one from before the passphrase gets one now.
        const passphraseSeed = voter?.passphraseSeed ?? newPassphraseSeed();
        if (voter !== null) voter.passphraseSeed = passphraseSeed;
        const passphraseKey = simPassphraseKey(passphraseSeed);
        const created = await yearRetry(() =>
          sim.client.call(
            countyId,
            {
              method: 'POST',
              path: '/applications',
              body: { countyId, identity, registrationYear: year, passphraseKey },
              schema: ApplicationCreatedSchema,
              once: true,
            },
            signal,
          ),
        );
        const reg: SimRegistration = {
          year,
          applicationId: created.applicationId,
          statusToken: created.statusToken,
          status: 'submitted',
          reason: null,
          updatedAt: sim.now().toISOString(),
        };
        if (voter === null) {
          votersOf(countyId).push({
            k,
            identityIndex: SIM_VOTER_IDENTITY_OFFSET + k,
            credential: null,
            passphraseSeed,
            registrations: [reg],
          });
        } else {
          putRegistration(voter, reg);
        }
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
    targeted(plan).flatMap((voter) => {
      const reg = regOf(voter);
      return reg !== null && reg.status === 'submitted' ? [{ plan, reg }] : [];
    }),
  );
  let approved = 0;
  report(`Approving ${approveTasks.length} applications`);
  await forEachLimited(approveTasks, MAX_VOTER_FLOWS, async ({ plan, reg }) => {
    throwIfAborted(signal);
    const countyId = plan.county.id;
    await step(countyId, reg, async () => {
      try {
        const answer = await yearRetry(() =>
          registrar(countyId).call(
            {
              method: 'POST',
              path: `/registrar/applications/${reg.applicationId}/approve`,
              body: CODE_BODY,
              schema: RegistrarActionResponseSchema,
            },
            signal,
          ),
        );
        // The answer's enrollment code is not kept: enrollment issues a fresh one. A renewal gets
        // none at all (the county linked the voter's existing account).
        await update(countyId, reg, {
          status: voterStatusOf(answer.application.status),
          reason: answer.application.reason,
        });
        checkYearPassed(answer.application.reason);
      } catch (error) {
        // Already decided (e.g. a previous run approved it but stopped before saving).
        if (error instanceof TierError && error.status === 409) await refresh(countyId, reg);
        else throw error;
      }
    });
    approved += 1;
    report(`${plan.county.name}: approved ${approved} of ${approveTasks.length}`);
  });

  // ---- 2b. reject simulated applications sim-data does not know (their answer was lost) ----
  // They would otherwise stay in the registrar queue and clash at the state with the same voter's
  // new application. Approved ones have left the submitted list by now, so what is left there is
  // the orphans and people's own (the automatic simulated registrar never touches either).
  report('Checking the registrar queues for lost applications');
  let orphans = 0;
  for (const plan of plans) {
    throwIfAborted(signal);
    const countyId = plan.county.id;
    const known = new Set(
      votersOf(countyId).flatMap((v) => v.registrations.map((r) => r.applicationId)),
    );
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
      targeted(plan).flatMap((voter) => {
        const reg = regOf(voter);
        return reg !== null && reg.status === 'pending_federal' ? [{ plan, reg }] : [];
      }),
    );
    if (waiting.length === 0) break;
    const first = waiting[0] as { plan: Plan };
    const inFirst = waiting.filter((w) => w.plan === first.plan).length;
    report(
      waiting.length === inFirst
        ? `${first.plan.county.name}: waiting for ${inFirst} registrations`
        : `Waiting for ${waiting.length} registrations (${first.plan.county.name}: ${inFirst})`,
    );
    await forEachLimited(waiting, MAX_VOTER_FLOWS, async ({ plan, reg }) => {
      throwIfAborted(signal);
      await step(plan.county.id, reg, () => refresh(plan.county.id, reg));
    });
    for (const w of waiting) checkYearPassed(w.reg.reason);
    const still = waiting.filter((w) => w.reg.status === 'pending_federal').length;
    if (still === 0 || Date.now() >= deadline) break;
    await sleep(sim.pollIntervalMs, signal);
  }

  // ---- 4. enroll a passkey for each registered voter without one (renewals already have one) ----
  const enrollTasks = plans.flatMap((plan) =>
    targeted(plan).flatMap((voter) => {
      const reg = regOf(voter);
      return reg !== null && reg.status === 'registered' && voter.credential === null
        ? [{ plan, voter, reg }]
        : [];
    }),
  );
  let enrolled = 0;
  report(`Enrolling ${enrollTasks.length} passkeys`);
  await forEachLimited(enrollTasks, MAX_VOTER_FLOWS, async ({ plan, voter, reg }) => {
    throwIfAborted(signal);
    const countyId = plan.county.id;
    await step(countyId, reg, async () => {
      let answer;
      try {
        answer = await registrar(countyId).call(
          {
            method: 'POST',
            path: `/registrar/applications/${reg.applicationId}/enrollment-code`,
            body: CODE_BODY,
            schema: RegistrarActionResponseSchema,
          },
          signal,
        );
      } catch (error) {
        if (!(error instanceof TierError)) throw error;
        // No longer registered (e.g. held for review since): record what the county says.
        if (error.errorCode === 'not_registered') {
          await refresh(countyId, reg);
          return;
        }
        if (error.errorCode !== 'already_enrolled') throw error;
        // The county holds a passkey sim-data has none for: an earlier run enrolled it but
        // stopped before saving it. As the registrar, revoke it and issue a recovery code.
        answer = await registrar(countyId).call(
          {
            method: 'POST',
            path: `/registrar/applications/${reg.applicationId}/recovery`,
            body: RECOVERY_BODY,
            schema: RegistrarActionResponseSchema,
            once: true,
          },
          signal,
        );
      }
      if (answer.enrollmentCode === null) {
        // Registered no longer (recovery gives a held voter no code): record what it is now.
        if (answer.application.status !== 'registered') {
          await update(countyId, reg, {
            status: voterStatusOf(answer.application.status),
            reason: answer.application.reason,
          });
          return;
        }
        throw new TierError('tier_error', countyId, 200, 'no_code');
      }
      const code = answer.enrollmentCode.code;
      const va = newAuthenticator(sim.web);
      // The voter's seed signs the county's challenge; none (a voter from before the passphrase
      // whose registration is legacy): the county asks for no proof.
      const seed = voter.passphraseSeed === undefined ? null : b64uToBytes(voter.passphraseSeed);
      try {
        await enrollWithCode(sim.client, countyId, va, code, signal, { seed });
      } finally {
        seed?.fill(0);
      }
      const [credential] = va.exportCredentials();
      if (credential === undefined) throw new Error('the authenticator holds no credential');
      voter.credential = credential;
      await update(countyId, reg, { status: 'registered', reason: null });
    });
    enrolled += 1;
    report(`${plan.county.name}: enrolled ${enrolled} of ${enrollTasks.length}`);
  });

  await sim.store.flush();
  const counties = plans.map((plan): SimRegisterCountyV5 => {
    const all = votersOf(plan.county.id);
    const mine = targeted(plan);
    return {
      countyId: plan.county.id,
      target: plan.target,
      enrolled: all.filter((v) => v.credential !== null).length,
      registered: all.filter((v) => registeredFor(v, year)).length,
      renewed: mine.filter((v) => renewing.has(v) && registeredFor(v, year)).length,
      waiting: mine.filter((v) => !isFinal(v)).length,
      failed:
        plan.failedThisRun +
        mine.filter((v) => {
          const reg = regOf(v);
          return reg !== null && FAILED.has(reg.status);
        }).length,
    };
  });
  report('Registration done');
  sim.log('info', 'simulated registration finished', {
    year,
    counties: counties.length,
    registered: counties.reduce((n, c) => n + c.registered, 0),
    renewed: counties.reduce((n, c) => n + c.renewed, 0),
    enrolled: counties.reduce((n, c) => n + c.enrolled, 0),
    waiting: counties.reduce((n, c) => n + c.waiting, 0),
    failed: counties.reduce((n, c) => n + c.failed, 0),
  });
  return { kind: 'register', year, counties };
}
