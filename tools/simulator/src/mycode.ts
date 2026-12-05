// POST /sim/my-code (hosting spec 4.3): the applicant's own browser asks for the enrollment code
// the automatic simulated registrar issued for its application (auto-approve.ts; site restructure
// B5). The simulator holds such codes in memory only and
// never shows them in the status. It releases one only after the county itself confirmed, with
// GET /applications/<id>/status and the applicant's status token, that the request comes from
// whoever holds that token and that the application is registered. The status token passes
// through transiently: it is never stored, logged or echoed. In public mode the county is asked on
// the visitor's behalf (their cf-connecting-ip), so it applies that visitor's own status budget and
// the simulator's local budget stays its own (review F4); the county's 429 is passed on as a 429.
// A confirmed registered application with no code held becomes a code request: the next pass
// issues one, and the browser's next ask gets it. A held 16-character code (a registration with a
// passphrase key; DESIGN 5, 6) is released only when the request says the page can show one
// (`acceptLongCodes`, sent by the new site only); otherwise the answer keeps its old shape with
// `enrollmentCode: null`, and no code request is recorded. The new site also names the code it saw
// fail (`failedCode`): a held code equal to it is dropped first, so a new one is requested.
import {
  ApplicationStatusViewSchema,
  listCountyIds,
  parseEnrollmentCode,
  SIM_AUTO_APPROVE,
  SIM_MY_CODE_FORMAT,
  SimMyCodeRequestSchema,
  type ApplicationStatusView,
  type SimMyCodeRequest,
  type SimMyCodeResponse,
} from '@vs/shared';
import { pruneManualCodes } from './approve.js';
import { recordCodeRequest, type SimContext } from './context.js';
import { InterruptedError } from './errors.js';
import { parseBody, SimHttpError } from './server.js';
import { TierError } from './tiers.js';

/** XXXX-XXXX-XXXX: a 12-character code as displayed (a 16-character one has 19). */
export const SHORT_CODE_DISPLAY_CHARS = 14;

/** One try, 5 s: an interactive request must not sit through the job retry backoff. */
export const MY_CODE_TIMEOUT_MS = 5_000;

const notFound = (): SimHttpError =>
  new SimHttpError(404, 'not_found', 'no such application, or the status token does not match');
const unavailable = (countyId: string): SimHttpError =>
  new SimHttpError(503, 'tier_unavailable', `${countyId} could not confirm the application now`);

/**
 * The county's own confirmation of an application, asked with the applicant's status token (one
 * try, MY_CODE_TIMEOUT_MS; in public mode on the visitor's behalf). Shared by POST /sim/my-code,
 * /sim/check-in and /sim/recovery-check-in (Phase 5a spec 7.9). Throws SimHttpError: 400
 * unknown_county, 404 not_found (unknown id and wrong token look the same, as at the county), 429
 * rate_limited (the visitor's own status budget at the county), 503 tier_unavailable.
 */
export async function confirmApplication(
  sim: SimContext,
  request: SimMyCodeRequest,
  signal: AbortSignal,
  clientIp: string | null,
): Promise<{ applicationId: string; view: ApplicationStatusView }> {
  if (!listCountyIds(sim.cfg).includes(request.countyId)) {
    throw new SimHttpError(400, 'unknown_county', `${request.countyId} is not a county here`);
  }
  // The county lower-cases application ids; so do the registrar queue and the held codes.
  const applicationId = request.applicationId.toLowerCase();

  let view: ApplicationStatusView;
  try {
    view = await sim.client.call(
      request.countyId,
      {
        method: 'GET',
        path: `/applications/${applicationId}/status`,
        token: request.statusToken,
        schema: ApplicationStatusViewSchema,
        maxTries: 1,
        timeoutMs: MY_CODE_TIMEOUT_MS,
        ...(clientIp !== null ? { clientIp } : {}),
      },
      signal,
    );
  } catch (error) {
    if (error instanceof TierError && (error.status === 401 || error.status === 404)) {
      throw notFound(); // unknown id and wrong token look the same, as at the county
    }
    if (error instanceof TierError && error.status === 429 && clientIp !== null) {
      // The visitor's own status budget at the county (shared with the wizard's checks).
      throw new SimHttpError(
        429,
        'rate_limited',
        'too many status checks from your address at this county',
        error.retryAfterMs ?? 60_000,
      );
    }
    if (error instanceof TierError || error instanceof InterruptedError) {
      throw unavailable(request.countyId); // unreachable, 5xx, 429, an invalid answer, closing
    }
    throw error;
  }
  if (view.applicationId.toLowerCase() !== applicationId || view.countyId !== request.countyId) {
    throw notFound();
  }
  return { applicationId, view };
}

/**
 * Steps 2-6 of hosting spec 4.3 (the caller applied the per-client limit, step 1). `clientIp`: the
 * visitor's validated address in public mode (null in local mode). Throws SimHttpError: 400
 * bad_request / unknown_county, 404 not_found, 429 rate_limited, 503 tier_unavailable.
 */
export async function releaseMyCode(
  sim: SimContext,
  body: unknown,
  signal: AbortSignal,
  clientIp: string | null = null,
): Promise<SimMyCodeResponse> {
  const request = parseBody(SimMyCodeRequestSchema, body);
  const { applicationId, view } = await confirmApplication(sim, request, signal, clientIp);

  pruneManualCodes(sim);
  // The page says this code failed (review PP-1): a held code equal to it is dead (used up, or
  // cancelled after 5 wrong passphrases) and is never released again. Without this, a dead 14-day
  // code of an application the registrar queue no longer shows (step 3c of the pass sees only the
  // 50 most recent) would be handed out until it expired, and no new code would ever be asked for.
  const failed = request.failedCode === undefined ? null : parseEnrollmentCode(request.failedCode);
  const before = sim.manualCodes.get(applicationId);
  if (
    failed !== null &&
    before !== undefined &&
    before.countyId === request.countyId &&
    parseEnrollmentCode(before.code) === failed
  ) {
    sim.manualCodes.delete(applicationId);
    sim.log('info', 'held enrollment code dropped: it failed', { county: request.countyId });
  }
  const held = sim.manualCodes.get(applicationId);
  const usable =
    held !== undefined &&
    held.countyId === request.countyId &&
    Date.parse(held.expiresAt) > sim.now().getTime() &&
    view.status === 'registered';
  // A 16-character code (a registration with a passphrase) only to a page that can show one: the
  // deployed older site parses 12-character codes only, and never sends the opt-in.
  const fits =
    held !== undefined &&
    (held.code.length === SHORT_CODE_DISPLAY_CHARS || request.acceptLongCodes === true);
  const release = usable && fits;
  if (release) {
    sim.log('info', 'enrollment code released', { county: request.countyId });
  } else if (usable) {
    // Held, but the page is out of date: no code and no code request (the held one stands).
    sim.log('info', 'enrollment code withheld: page out of date', { county: request.countyId });
  } else if (view.status === 'registered') {
    // Registered but no code held (approved before the state answered, the code expired, or a
    // restart lost it): a code request for the simulated registrar's next pass, which is started
    // early. The browser asks again and gets the code once a pass issued it (spec B5).
    recordCodeRequest(
      sim.codeRequests,
      applicationId,
      { countyId: request.countyId, atMs: sim.now().getTime() },
      SIM_AUTO_APPROVE.maxWantedCodes,
    );
    sim.log('info', 'enrollment code requested', { county: request.countyId });
    sim.nudgeApprover();
  }
  return {
    format: SIM_MY_CODE_FORMAT,
    countyId: request.countyId,
    applicationId,
    status: view.status,
    // The code stays held until it expires: the applicant may reload the page.
    enrollmentCode: release ? { code: held.code, expiresAt: held.expiresAt } : null,
  };
}
