// One pass of the automatic simulated registrar (DESIGN 20; site restructure spec B3). As each
// county's registrar, with the sessions setup made, it approves every submitted application the
// simulator did not create (a person's own, from the website's Register to vote flow) once it is
// checked in (POST /sim/check-in, the wizard's simulated DMV check-in; Phase 5a spec 7.9) or, for a
// site that never checks in, once it is SIM_AUTO_APPROVE.uncheckedApproveAfterMs old; never an
// application used for "Lost your passkey?" (a recovery vehicle). It issues an
// enrollment code (a) when the approval registered the applicant at once and (b) when the
// applicant's own browser asked for one (a code request, mycode.ts). The codes are held in memory
// only until they expire: never in sim-data, never logged, never in the status (only their count).
// sim-data/issued-codes.json records only which applications got one and until when, so after a
// restart (the memory is gone, the county still reports the code active) a code request replaces
// exactly those (review F7), never one a human registrar issued. Each code goes to its applicant's
// own browser through POST /sim/my-code, after the county confirmed the applicant's status token
// (hosting spec 4.3).
//
// An application with a simulated voter's identity is the simulator's own even when sim-data does
// not know it (an answer lost to a stop or a timeout): it is never touched here, and Simulate
// registration rejects it as a duplicate. Applications held for review (pending_review), rejected
// ones and those waiting for the state or federal (approved, pending_federal) are never acted on.
// Every tier call is tried once with a short timeout; a county that fails is skipped and backs off.
// Logs carry counties, counts, HTTP statuses and error codes only: never an application id, a code,
// a token or an identity field.
//
// The enrollment passphrase (DESIGN 5, 6): approve and enrollment-code opt in to 16-character codes
// (acceptLongCodes), as the new site's registrar page does, so an application filed with a
// passphrase key gets its mailed-letter code (16 characters, 14 days) and one without gets the
// legacy 12-character code. A held code may therefore live 14 days: still memory only, at most
// SIM_MANUAL_CODES_MAX held. POST /sim/my-code releases a 16-character code only to a page that
// says it can show one. An application gets at most SIM_CODES_PER_APPLICATION codes a day from
// here (each new code allows 5 more passphrase guesses; review PP-3).
import {
  listCounties,
  LONG_ENROLLMENT_CODE_CHARS,
  parseEnrollmentCode,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  SIM_AUTO_APPROVE,
  type RegistrarApplication,
  type RegistrarQueue,
  type SimAutoApprovePass,
  type SimError,
} from '@vs/shared';
import { WrongSessionError, type ActorSession } from './actors.js';
import { forEachLimited, type SimContext } from './context.js';
import { InterruptedError, SimJobError } from './errors.js';
import { isCheckedIn, pruneCheckIns } from './check-in.js';
import { simErrorOf } from './jobs.js';
import { simulatedLicences } from './register.js';
import { SIM_ISSUED_CODES_FORMAT, SIM_ISSUED_CODES_MAX, SimDataError } from './store.js';

/** The registrar bodies with the new site's opt-in to 16-character codes. */
const CODE_BODY = { acceptLongCodes: true } as const;
/** At most this many held codes (the oldest dropped first; as many as issued-codes.json keeps). */
export const SIM_MANUAL_CODES_MAX = SIM_ISSUED_CODES_MAX;
/**
 * At most `max` 16-character codes per application per `windowMs` from the automatic simulated
 * registrar (review PP-3): the first code and two replacements a day. In the demo the status
 * token is the mailbox, and each new code allows 5 more passphrase guesses; without a limit, "Get
 * a new code" in a loop would bound online guessing only by the rate limits. Memory only (a
 * restart forgets it).
 */
export const SIM_CODES_PER_APPLICATION = { max: 3, windowMs: 86_400_000 } as const;
import { NO_ANSWER, TierError, type TierCall } from './tiers.js';

/** Per-application backoff after a refusal that is not about the county (10 s doubling, 10 min). */
export const APP_BACKOFF_BASE_MS = 10_000;
export const APP_BACKOFF_MAX_MS = 600_000;
/** At most this many per-application backoffs and "unknown ours" ids are remembered. */
export const APPROVAL_MEMORY_MAX = 1000;

export interface Backoff {
  failures: number; // in a row
  untilMs: number; // sim.now() ms
}

export interface IssuedEntry {
  countyId: string;
  expiresMs: number;
}

/** What the automatic simulated registrar remembers from pass to pass (memory only). */
export interface ApprovalMemory {
  readonly countyBackoff: Map<string, Backoff>;
  readonly appBackoff: Map<string, Backoff>;
  /** Applications whose approve or enrollment-code answer was lost (NO_ANSWER): the county's active
   *  code may be one the simulator issued without knowing it, so a code request may replace it. */
  readonly unknownOurs: Set<string>;
  /** simulatedLicences per county, computed once. */
  readonly licences: Map<string, Set<string>>;
  /** issued-codes.json as last read or written (unexpired), null until the first pass reads it. */
  issued: Map<string, IssuedEntry> | null;
  /** When each application got its codes within SIM_CODES_PER_APPLICATION.windowMs (ms). */
  readonly codeTimes: Map<string, number[]>;
}

export function newApprovalMemory(): ApprovalMemory {
  return {
    countyBackoff: new Map(),
    appBackoff: new Map(),
    unknownOurs: new Set(),
    licences: new Map(),
    issued: null,
    codeTimes: new Map(),
  };
}

/** The application's codes within the window (older times dropped). */
function recentCodeTimes(memory: ApprovalMemory, id: string, nowMs: number): number[] {
  const times = (memory.codeTimes.get(id) ?? []).filter(
    (t) => nowMs - t < SIM_CODES_PER_APPLICATION.windowMs,
  );
  if (times.length === 0) memory.codeTimes.delete(id);
  else memory.codeTimes.set(id, times);
  return times;
}

/** Records a code issued to the application now (bounded like the other per-application memory). */
function noteCodeIssued(memory: ApprovalMemory, id: string, nowMs: number): void {
  const times = recentCodeTimes(memory, id, nowMs);
  memory.codeTimes.delete(id); // newest last, for the bound
  memory.codeTimes.set(id, [...times, nowMs]);
  for (const k of memory.codeTimes.keys()) {
    if (memory.codeTimes.size <= APPROVAL_MEMORY_MAX) break;
    memory.codeTimes.delete(k);
  }
}

export interface ApprovalPassResult {
  pass: SimAutoApprovePass;
  /** A per-pass budget stopped the pass while work remained. */
  capHit: boolean;
  /** A person's own application waits for its check-in or for the unchecked fallback age. */
  waiting: boolean;
}

/** Drops expired manual codes, and the oldest beyond SIM_MANUAL_CODES_MAX (called whenever the
 *  status is read, a pass runs or a code is asked for). */
export function pruneManualCodes(sim: SimContext): void {
  const now = sim.now().getTime();
  for (const [id, entry] of sim.manualCodes) {
    if (Date.parse(entry.expiresAt) <= now) sim.manualCodes.delete(id);
  }
  for (const id of sim.manualCodes.keys()) {
    if (sim.manualCodes.size <= SIM_MANUAL_CODES_MAX) break;
    sim.manualCodes.delete(id);
  }
}

/** Drops code requests older than wantedCodeTtlMs, and the oldest beyond maxWantedCodes. */
export function pruneCodeRequests(sim: SimContext): void {
  const now = sim.now().getTime();
  for (const [id, request] of sim.codeRequests) {
    if (now - request.atMs >= SIM_AUTO_APPROVE.wantedCodeTtlMs) sim.codeRequests.delete(id);
  }
  for (const id of sim.codeRequests.keys()) {
    if (sim.codeRequests.size <= SIM_AUTO_APPROVE.maxWantedCodes) break;
    sim.codeRequests.delete(id);
  }
}

/** The unexpired entries of sim-data/issued-codes.json by application id (expiry in ms). A file
 *  that cannot be read counts as empty (then nothing is replaced: the behaviour before F7). */
async function readIssued(sim: SimContext, nowMs: number): Promise<Map<string, IssuedEntry>> {
  const out = new Map<string, IssuedEntry>();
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

async function saveIssued(sim: SimContext, issued: Map<string, IssuedEntry>): Promise<void> {
  const nowMs = sim.now().getTime();
  for (const [id, e] of issued) if (e.expiresMs <= nowMs) issued.delete(id);
  const codes = [...issued]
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
    // Only a later restart would miss it (the code is then replaced on the next request).
    sim.log('warn', 'sim-data file not written', { code: 'write_failed' });
  }
}

/** Remembers `key` in a bounded insertion-ordered map or set (the oldest dropped). */
function remember<K>(set: Set<K>, key: K): void {
  set.delete(key);
  set.add(key);
  for (const k of set) {
    if (set.size <= APPROVAL_MEMORY_MAX) break;
    set.delete(k);
  }
}

function backOffApplication(memory: ApprovalMemory, id: string, nowMs: number): void {
  const failures = (memory.appBackoff.get(id)?.failures ?? 0) + 1;
  const wait = Math.min(APP_BACKOFF_MAX_MS, APP_BACKOFF_BASE_MS * 2 ** (failures - 1));
  memory.appBackoff.delete(id);
  memory.appBackoff.set(id, { failures, untilMs: nowMs + wait });
  for (const k of memory.appBackoff.keys()) {
    if (memory.appBackoff.size <= APPROVAL_MEMORY_MAX) break;
    memory.appBackoff.delete(k);
  }
}

/**
 * A county failure on an application's POST (spec B3): the tier unreachable (or a lost answer), 401
 * after the session's own re-login, 429, 503 or another 5xx, an invalid answer, a session of the
 * wrong role, or the pass interrupted. It ends that county's work for the pass; any other 4xx on a
 * POST is about that one application. On the queue GET every TierError is a county failure (the
 * pass worker below).
 */
function countyFailure(error: unknown): boolean {
  if (error instanceof WrongSessionError || error instanceof InterruptedError) return true;
  if (!(error instanceof TierError)) return false;
  if (error.code === 'tier_unreachable') return true;
  const s = error.status;
  return s === null || s < 400 || s === 401 || s === 429 || s >= 500;
}

/** 409 (decided by someone else meanwhile, or not in a state for it) or 404 (gone). */
function decidedElsewhere(error: unknown): boolean {
  return error instanceof TierError && (error.status === 409 || error.status === 404);
}

/** The pass's `problem`: tiers, statuses and error codes only. */
function problemOf(countyId: string, error: unknown): SimError {
  if (error instanceof WrongSessionError) {
    return {
      code: 'setup_failed',
      message: `${countyId}: the simulated registrar got a session of the wrong role`,
    };
  }
  return simErrorOf(error);
}

function logCode(error: unknown): string {
  if (error instanceof TierError) return error.errorCode ?? error.code;
  if (error instanceof SimJobError) return error.code;
  if (error instanceof WrongSessionError) return 'wrong_session';
  return 'internal';
}

/**
 * One pass over every county (spec B3). Resolves to its summary; rejects only on an unexpected
 * (non-tier) error. Never runs setup, never enrolls, never touches a simulated identity.
 */
export async function runApprovalPass(
  sim: SimContext,
  memory: ApprovalMemory,
  signal: AbortSignal,
): Promise<ApprovalPassResult> {
  const A = SIM_AUTO_APPROVE;
  // ---- 1. prune ----
  pruneManualCodes(sim);
  pruneCodeRequests(sim);
  const startMs = sim.now().getTime();
  pruneCheckIns(sim.checkIns, startMs);
  pruneCheckIns(sim.recoveryVehicles, startMs);
  memory.issued ??= await readIssued(sim, startMs);
  const issued = memory.issued;
  for (const [id, e] of issued) if (e.expiresMs <= startMs) issued.delete(id);

  // ---- 2. eligible counties and the pass's budgets ----
  const counties = listCounties(sim.cfg);
  const eligible = counties.filter((c) => {
    if (!sim.registrars.has(c.id)) return false;
    const b = memory.countyBackoff.get(c.id);
    return b === undefined || b.untilMs <= startMs;
  });
  let countiesSkipped = counties.length - eligible.length;
  let countiesChecked = 0;
  let approved = 0;
  let codesIssued = 0;
  let capHit = false;
  let waiting = false;
  let problem: SimError | null = null;
  let heldAny = false;
  const budget = { approvals: A.maxApprovalsPerPass, codes: A.maxCodesPerPass };
  const issuedThisPass = new Set<string>();
  const simulatedIds = new Set(
    [...sim.voters.values()].flatMap((list) =>
      list.flatMap((v) => v.registrations.map((r) => r.applicationId)),
    ),
  );
  const licencesOf = (countyId: string): Set<string> => {
    let set = memory.licences.get(countyId);
    if (set === undefined) {
      set = simulatedLicences(sim.cfg, countyId);
      memory.licences.set(countyId, set);
    }
    return set;
  };
  /** A person's own application: neither a cached simulated voter's nor a simulated identity. */
  const own = (a: RegistrarApplication): boolean =>
    !simulatedIds.has(a.applicationId) && !licencesOf(a.countyId).has(a.identity.licenceNumber);

  const hold = (
    countyId: string,
    applicationId: string,
    code: { code: string; expiresAt: string },
  ): void => {
    sim.manualCodes.delete(applicationId); // newest last, for the cap
    sim.manualCodes.set(applicationId, {
      countyId,
      applicationId,
      code: code.code,
      expiresAt: code.expiresAt,
    });
    pruneManualCodes(sim);
    issued.set(applicationId, { countyId, expiresMs: Date.parse(code.expiresAt) });
    // Only a 16-character code counts: it is what passphrase guesses are spent on (a legacy
    // 12-character code enrolls alone and expires in 15 minutes, so it may need renewing often).
    if (parseEnrollmentCode(code.code)?.length === LONG_ENROLLMENT_CODE_CHARS) {
      noteCodeIssued(memory, applicationId, sim.now().getTime());
    }
    issuedThisPass.add(applicationId);
    codesIssued += 1; // every code the county issued to the simulated registrar this pass
    heldAny = true;
  };

  const runCounty = async (countyId: string, session: ActorSession): Promise<void> => {
    const call = <T>(request: Omit<TierCall<T>, 'token'>): Promise<T> => {
      if (signal.aborted) throw new InterruptedError();
      return session.call({ ...request, maxTries: 1, timeoutMs: A.callTimeoutMs }, signal);
    };

    // ---- 3a. the queue ----
    const queue: RegistrarQueue = await call({
      method: 'GET',
      path: '/registrar/queue',
      schema: RegistrarQueueSchema,
    });

    // ---- 3b. approvals (oldest first): checked in, or old enough (the unchecked fallback) ----
    for (const app of queue.submitted) {
      if (!own(app)) continue;
      const id = app.applicationId;
      if (sim.recoveryVehicles.has(id)) continue; // "Lost your passkey?": never approved
      const old = Date.parse(app.submittedAt) <= sim.now().getTime() - A.uncheckedApproveAfterMs;
      if (!isCheckedIn(sim, id, countyId) && !old) {
        waiting = true;
        continue;
      }
      const back = memory.appBackoff.get(id);
      if (back !== undefined && back.untilMs > sim.now().getTime()) continue;
      if (budget.approvals <= 0) {
        capHit = true;
        break;
      }
      budget.approvals -= 1;
      try {
        const answer = await call({
          method: 'POST',
          path: `/registrar/applications/${id}/approve`,
          body: CODE_BODY,
          schema: RegistrarActionResponseSchema,
          once: true,
        });
        approved += 1;
        memory.appBackoff.delete(id);
        sim.checkIns.delete(id);
        // Registered at once: the code comes with the approval; hold it for the applicant.
        if (answer.enrollmentCode !== null) hold(countyId, id, answer.enrollmentCode);
      } catch (error) {
        budget.approvals += 1;
        if (decidedElsewhere(error)) continue;
        if (error instanceof TierError && error.errorCode === NO_ANSWER) {
          remember(memory.unknownOurs, id); // a code may have been issued in the lost answer
          throw error;
        }
        // No session left: the 4xx came from a refused re-login, so the county is at fault.
        if (countyFailure(error) || !(error instanceof TierError) || !session.loggedIn) throw error;
        backOffApplication(memory, id, sim.now().getTime());
        sim.log('warn', 'approve refused', {
          county: countyId,
          status: error.status,
          code: error.errorCode,
        });
      }
    }

    // ---- 3c. held codes the county no longer reports as the active one ----
    const shown = new Map<string, RegistrarApplication>();
    for (const app of [...queue.submitted, ...queue.recent]) shown.set(app.applicationId, app);
    for (const app of shown.values()) {
      const id = app.applicationId;
      if (!own(app) || issuedThisPass.has(id)) continue;
      const held = sim.manualCodes.get(id);
      if (held === undefined) continue;
      const active = app.enrollment.activeCodeExpiresAt;
      if (
        app.status !== 'registered' ||
        app.enrollment.activePasskeys > 0 ||
        active === null ||
        Date.parse(active) !== Date.parse(held.expiresAt)
      ) {
        sim.manualCodes.delete(id); // used, superseded or expired: never released again
      }
    }

    // ---- 3d. code requests of this county (oldest first) ----
    for (const [id, request] of [...sim.codeRequests]) {
      if (request.countyId !== countyId) continue;
      if (issuedThisPass.has(id) || sim.manualCodes.has(id)) {
        sim.codeRequests.delete(id);
        continue;
      }
      if (simulatedIds.has(id)) {
        sim.codeRequests.delete(id);
        continue;
      }
      const app = shown.get(id);
      if (app !== undefined) {
        if (!own(app) || app.status !== 'registered' || app.enrollment.activePasskeys > 0) {
          sim.codeRequests.delete(id);
          continue;
        }
        const active = app.enrollment.activeCodeExpiresAt;
        if (active !== null && Date.parse(active) > sim.now().getTime()) {
          // An unexpired code is active: replace it only if it is ours (lost on a restart or in a
          // lost answer). A human registrar's code is never replaced.
          const ours =
            issued.get(id)?.expiresMs === Date.parse(active) || memory.unknownOurs.has(id);
          if (!ours) {
            sim.codeRequests.delete(id);
            continue;
          }
        }
      }
      // Not in the snapshot (pushed out of the 50 recent): the request came from the holder of its
      // status token; the county refuses (409) if it is not registered or already has a passkey.
      // Enough codes for one day (review PP-3): no more, so a stolen status token cannot turn
      // "Get a new code" into unbounded passphrase guessing. The voter re-registers in person.
      if (
        recentCodeTimes(memory, id, sim.now().getTime()).length >= SIM_CODES_PER_APPLICATION.max
      ) {
        sim.codeRequests.delete(id);
        sim.log('warn', 'enrollment code not issued: daily limit for the application', {
          county: countyId,
        });
        continue;
      }
      if (budget.codes <= 0) {
        capHit = true;
        break;
      }
      budget.codes -= 1;
      try {
        const answer = await call({
          method: 'POST',
          path: `/registrar/applications/${id}/enrollment-code`,
          body: CODE_BODY,
          schema: RegistrarActionResponseSchema,
          once: true,
        });
        if (answer.enrollmentCode !== null) {
          hold(countyId, id, answer.enrollmentCode);
          memory.unknownOurs.delete(id);
        } else {
          budget.codes += 1;
        }
        sim.codeRequests.delete(id);
      } catch (error) {
        budget.codes += 1;
        if (decidedElsewhere(error)) {
          sim.codeRequests.delete(id);
          continue;
        }
        if (error instanceof TierError && error.errorCode === NO_ANSWER) {
          remember(memory.unknownOurs, id);
          throw error; // the request is kept
        }
        if (countyFailure(error) || !(error instanceof TierError) || !session.loggedIn) throw error;
        sim.codeRequests.delete(id);
        sim.log('warn', 'enrollment code refused', {
          county: countyId,
          status: error.status,
          code: error.errorCode,
        });
      }
    }
    countiesChecked += 1;
  };

  try {
    await forEachLimited(eligible, A.countyConcurrency, async (county) => {
      const session = sim.registrars.get(county.id);
      if (session === undefined || signal.aborted) {
        countiesSkipped += 1;
        return;
      }
      try {
        await runCounty(county.id, session);
        const back = memory.countyBackoff.get(county.id);
        if (back !== undefined) {
          memory.countyBackoff.delete(county.id);
          sim.log('info', 'auto-approve county available again', { county: county.id });
        }
      } catch (error) {
        // Whatever a tier answered (any status, e.g. a 403 on the queue or a refused re-login) or a
        // job error ends only this county's work for the pass (review F2): it is skipped and backs
        // off, and the other counties go on. Only an unexpected (non-tier) error fails the pass.
        if (
          !countyFailure(error) &&
          !(error instanceof TierError) &&
          !(error instanceof SimJobError)
        ) {
          throw error;
        }
        countiesSkipped += 1;
        if (signal.aborted) return; // closing: no backoff, no warning
        const nowMs = sim.now().getTime();
        const failures = (memory.countyBackoff.get(county.id)?.failures ?? 0) + 1;
        const retryAfter = error instanceof TierError ? (error.retryAfterMs ?? 0) : 0;
        const wait = Math.max(
          Math.min(A.countyBackoffMaxMs, A.countyBackoffBaseMs * 2 ** (failures - 1)),
          retryAfter,
        );
        memory.countyBackoff.set(county.id, { failures, untilMs: nowMs + wait });
        problem ??= problemOf(county.id, error);
        if (failures === 1) {
          sim.log('warn', 'auto-approve county unavailable', {
            county: county.id,
            status: error instanceof TierError ? error.status : null,
            code: logCode(error),
          });
        }
      }
    });
  } finally {
    // ---- 4. the issued-codes record, written once (even when the pass fails: the codes were
    // issued either way, so a restart must still be able to replace them) ----
    if (heldAny) await saveIssued(sim, issued);
  }

  // ---- 5. the summary ----
  const pass: SimAutoApprovePass = {
    finishedAt: sim.now().toISOString(),
    countiesChecked,
    countiesSkipped,
    approved,
    codesIssued,
    problem,
  };
  if (approved + codesIssued > 0) {
    sim.log('info', 'auto-approve pass', {
      approved,
      codesIssued,
      countiesChecked,
      countiesSkipped,
    });
  }
  return { pass, capHit, waiting };
}

/** Whether a code request is still open for a county the next pass will check. */
export function openCodeRequests(sim: SimContext, memory: ApprovalMemory): boolean {
  const nowMs = sim.now().getTime();
  for (const request of sim.codeRequests.values()) {
    if (!sim.registrars.has(request.countyId)) continue;
    const back = memory.countyBackoff.get(request.countyId);
    if (back === undefined || back.untilMs <= nowMs) return true;
  }
  return false;
}
