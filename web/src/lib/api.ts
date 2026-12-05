// Typed client for the county routes of spec §9.1 and §9.2 and the Phase 3 election routes (federal
// lifecycle and every tier's election status). Phase 5b: the count (federal's count view, start
// the count, the trustees' decryption shares, certify), every tier's results, its reconcile summary
// and its alerts. Every response is validated with the shared zod schema; every non-2xx becomes an
// ApiError. Nothing here logs request or response data.
import {
  AlertListSchema,
  ApplicationCreatedSchema,
  ApplicationRegistrationViewSchema,
  ApplicationStatusViewSchema,
  CountViewSchema,
  DemoYearStatusSchema,
  ElectionDetailSchema,
  ElectionListSchema,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  OkSchema,
  PasskeyListSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  PassphraseChallengeResponseSchema,
  ReconcileSummarySchema,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  SessionViewSchema,
  TierCountsSchema,
  TierElectionStatusSchema,
  TierResultsSchema,
  VoterRegistrationsViewSchema,
  VoterRegistrationViewSchema,
  type AlertList,
  type ApplicationCreated,
  type ApplicationRegistrationView,
  type ApplicationStatusView,
  type AuthenticationResponseJson,
  type CountView,
  type CreateElectionRequestInput,
  type DemoYearStatus,
  type ElectionDetail,
  type ElectionList,
  type FinalizeManifestRequest,
  type IdentityInput,
  type JurisdictionsConfig,
  type LoginOptionsResponse,
  type LoginVerifyResponse,
  type Ok,
  type PasskeyList,
  type PasskeyRegisterOptionsResponse,
  type PasskeyRegisterVerifyResponse,
  type PassphraseChallengeResponse,
  type PassphraseKey,
  type PassphraseProof,
  type ReconcileSummary,
  type RegistrarActionResponse,
  type RegistrarQueue,
  type RegistrarRejectReason,
  type RegistrationResponseJson,
  type SessionView,
  type TierCounts,
  type TierElectionStatus,
  type TierResults,
  type TrusteePublicKeyWire,
  type TrusteeSharesFile,
  type VoterRegistrationsView,
  type VoterRegistrationView,
} from '@vs/shared';
import { tierBaseUrl, type ApiTarget } from './tiers.js';

/** A failed API call. status 0 = the server could not be reached. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | null;
  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Structural view of a zod schema: only safeParse is used (web does not import zod itself). */
export interface Schema<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

export interface CallOptions {
  method: 'GET' | 'POST';
  body?: Record<string, unknown>;
  token?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseRetryAfter(header: string | null): number | null {
  if (header === null || !/^\d{1,6}$/.test(header.trim())) return null;
  return Number(header.trim());
}

/** Turns a non-2xx response into an ApiError ({ error, message? } bodies; anything else too). */
export async function errorFromResponse(res: Response): Promise<ApiError> {
  let body: unknown = null;
  try {
    const text = await res.text();
    body = text.length > 0 ? (JSON.parse(text) as unknown) : null;
  } catch {
    body = null;
  }
  const code =
    isRecord(body) && typeof body.error === 'string' && body.error.length > 0
      ? body.error
      : `http_${res.status}`;
  const message =
    isRecord(body) && typeof body.message === 'string' && body.message.length > 0
      ? body.message
      : `The server answered with HTTP ${res.status}.`;
  return new ApiError(res.status, code, message, parseRetryAfter(res.headers.get('retry-after')));
}

/** Validates every answer with `schema`; any failure becomes an ApiError. Never logs. */
export async function sendJson<T>(
  fetchFn: FetchLike,
  url: string,
  opts: CallOptions,
  schema: Schema<T>,
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const init: RequestInit = { method: opts.method, headers, cache: 'no-store' };
  if (opts.method === 'POST') {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body ?? {});
  }
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;

  let res: Response;
  try {
    res = await fetchFn(url, init);
  } catch {
    throw new ApiError(
      0,
      'network_error',
      'The server could not be reached. Check that the tier servers are running.',
    );
  }
  if (!res.ok) throw await errorFromResponse(res);

  let json: unknown;
  try {
    json = (await res.json()) as unknown;
  } catch {
    throw new ApiError(res.status, 'bad_response', 'The server sent a response that is not JSON.');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new ApiError(res.status, 'bad_response', 'The server sent an unexpected response.');
  }
  return parsed.data;
}

export interface ApiClientOptions {
  cfg: JurisdictionsConfig;
  target: ApiTarget;
  fetch?: FetchLike;
}

/** A code (with the passphrase proof when the county asked for one), or a session token. */
export type RegisterOptionsAuth =
  { enrollmentCode: string; passphraseProof?: PassphraseProof } | { token: string };

/** One typed function per tier route. Base URLs come from tierBaseUrl (dev proxy, API origin or publicUrl). */
export function createApiClient(options: ApiClientOptions) {
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const county = <T>(countyId: string, path: string, opts: CallOptions, schema: Schema<T>) =>
    // tierBaseUrl may throw TierNotDeployedError; inside the async chain it becomes a rejection.
    Promise.resolve().then(() =>
      sendJson(
        fetchFn,
        `${tierBaseUrl(options.cfg, countyId, options.target)}${path}`,
        opts,
        schema,
      ),
    );
  const id = (segment: string) => encodeURIComponent(segment);
  const FEDERAL = options.cfg.federal.id;

  return {
    // ---- applicant (public) ----
    /**
     * POST /applications. `registrationYear` (Phase 5a) is the year the page registers for; left
     * out, the county uses its own current year (what the site before 5a sent). `passphraseKey`
     * (the enrollment passphrase): the public half of the key this browser derived from the
     * voter's passphrase, with its salt and Argon2id parameters; never the passphrase itself.
     */
    apply(
      countyId: string,
      identity: IdentityInput,
      registrationYear?: number,
      passphraseKey?: PassphraseKey,
    ): Promise<ApplicationCreated> {
      const body: Record<string, unknown> = { countyId, identity };
      if (registrationYear !== undefined) body.registrationYear = registrationYear;
      if (passphraseKey !== undefined) {
        body.passphraseKey = {
          publicKey: passphraseKey.publicKey,
          kdf: {
            algorithm: passphraseKey.kdf.algorithm,
            version: passphraseKey.kdf.version,
            memoryKiB: passphraseKey.kdf.memoryKiB,
            iterations: passphraseKey.kdf.iterations,
            parallelism: passphraseKey.kdf.parallelism,
            salt: passphraseKey.kdf.salt,
          },
        };
      }
      return county(countyId, '/applications', { method: 'POST', body }, ApplicationCreatedSchema);
    },
    /** POST /applications for the county's current year (the same as apply without a year). */
    submitApplication(countyId: string, identity: IdentityInput): Promise<ApplicationCreated> {
      return county(
        countyId,
        '/applications',
        { method: 'POST', body: { countyId, identity } },
        ApplicationCreatedSchema,
      );
    },
    /**
     * GET /applications/:id/registration (Phase 5a): the status with the registration year and
     * whether a renewal kept an existing passkey. The status token goes as a Bearer header only.
     */
    applicationRegistration(
      countyId: string,
      applicationId: string,
      statusToken: string,
    ): Promise<ApplicationRegistrationView> {
      return county(
        countyId,
        `/applications/${id(applicationId)}/registration`,
        { method: 'GET', token: statusToken },
        ApplicationRegistrationViewSchema,
      );
    },
    applicationStatus(
      countyId: string,
      applicationId: string,
      statusToken: string,
    ): Promise<ApplicationStatusView> {
      return county(
        countyId,
        `/applications/${id(applicationId)}/status`,
        { method: 'GET', token: statusToken },
        ApplicationStatusViewSchema,
      );
    },

    // ---- passkeys and sessions ----
    /**
     * POST /passkeys/register/passphrase-challenge: for a valid, usable code, whether it needs the
     * registration's passphrase and, if so, a one-time challenge with the key's salt and Argon2id
     * parameters. A server before the passphrase answers 404 (callers treat it as not required).
     */
    passphraseChallenge(
      countyId: string,
      enrollmentCode: string,
    ): Promise<PassphraseChallengeResponse> {
      return county(
        countyId,
        '/passkeys/register/passphrase-challenge',
        { method: 'POST', body: { enrollmentCode } },
        PassphraseChallengeResponseSchema,
      );
    },
    passkeyRegisterOptions(
      countyId: string,
      auth: RegisterOptionsAuth,
    ): Promise<PasskeyRegisterOptionsResponse> {
      let opts: CallOptions;
      if ('enrollmentCode' in auth) {
        const body: Record<string, unknown> = { enrollmentCode: auth.enrollmentCode };
        if (auth.passphraseProof !== undefined) {
          body.passphraseProof = {
            challengeId: auth.passphraseProof.challengeId,
            challenge: auth.passphraseProof.challenge,
            signature: auth.passphraseProof.signature,
          };
        }
        opts = { method: 'POST', body };
      } else {
        opts = { method: 'POST', body: {}, token: auth.token };
      }
      return county(
        countyId,
        '/passkeys/register/options',
        opts,
        PasskeyRegisterOptionsResponseSchema,
      );
    },
    passkeyRegisterVerify(
      countyId: string,
      challengeId: string,
      response: RegistrationResponseJson,
      token?: string,
    ): Promise<PasskeyRegisterVerifyResponse> {
      const opts: CallOptions = { method: 'POST', body: { challengeId, response } };
      if (token !== undefined) opts.token = token;
      return county(
        countyId,
        '/passkeys/register/verify',
        opts,
        PasskeyRegisterVerifyResponseSchema,
      );
    },
    loginOptions(countyId: string): Promise<LoginOptionsResponse> {
      return county(
        countyId,
        '/login/options',
        { method: 'POST', body: {} },
        LoginOptionsResponseSchema,
      );
    },
    loginVerify(
      countyId: string,
      challengeId: string,
      response: AuthenticationResponseJson,
    ): Promise<LoginVerifyResponse> {
      return county(
        countyId,
        '/login/verify',
        { method: 'POST', body: { challengeId, response } },
        LoginVerifyResponseSchema,
      );
    },
    getSession(countyId: string, token: string): Promise<SessionView> {
      return county(countyId, '/session', { method: 'GET', token }, SessionViewSchema);
    },
    logout(countyId: string, token: string): Promise<Ok> {
      return county(countyId, '/logout', { method: 'POST', body: {}, token }, OkSchema);
    },
    listPasskeys(countyId: string, token: string): Promise<PasskeyList> {
      return county(countyId, '/passkeys', { method: 'GET', token }, PasskeyListSchema);
    },

    // ---- voter ----
    voterRegistration(countyId: string, token: string): Promise<VoterRegistrationView> {
      return county(
        countyId,
        '/voter/registration',
        { method: 'GET', token },
        VoterRegistrationViewSchema,
      );
    },

    /** GET /voter/registrations (Phase 5a): this voter's registrations, newest year first. */
    voterRegistrations(countyId: string, token: string): Promise<VoterRegistrationsView> {
      return county(
        countyId,
        '/voter/registrations',
        { method: 'GET', token },
        VoterRegistrationsViewSchema,
      );
    },

    // ---- registrar ----
    registrarQueue(countyId: string, token: string): Promise<RegistrarQueue> {
      return county(countyId, '/registrar/queue', { method: 'GET', token }, RegistrarQueueSchema);
    },
    approve(
      countyId: string,
      token: string,
      applicationId: string,
    ): Promise<RegistrarActionResponse> {
      return county(
        countyId,
        `/registrar/applications/${id(applicationId)}/approve`,
        // This page can show a 16-character code (a registration with a passphrase).
        { method: 'POST', body: { acceptLongCodes: true }, token },
        RegistrarActionResponseSchema,
      );
    },
    reject(
      countyId: string,
      token: string,
      applicationId: string,
      reason: RegistrarRejectReason,
    ): Promise<RegistrarActionResponse> {
      return county(
        countyId,
        `/registrar/applications/${id(applicationId)}/reject`,
        { method: 'POST', body: { reason }, token },
        RegistrarActionResponseSchema,
      );
    },
    issueEnrollmentCode(
      countyId: string,
      token: string,
      applicationId: string,
    ): Promise<RegistrarActionResponse> {
      return county(
        countyId,
        `/registrar/applications/${id(applicationId)}/enrollment-code`,
        { method: 'POST', body: { acceptLongCodes: true }, token },
        RegistrarActionResponseSchema,
      );
    },
    recovery(
      countyId: string,
      token: string,
      applicationId: string,
    ): Promise<RegistrarActionResponse> {
      return county(
        countyId,
        `/registrar/applications/${id(applicationId)}/recovery`,
        { method: 'POST', body: { identityReverified: true, acceptLongCodes: true }, token },
        RegistrarActionResponseSchema,
      );
    },

    // ---- election lifecycle (federal; reads are public, actions need an admin session) ----
    listElections(): Promise<ElectionList> {
      return county(FEDERAL, '/elections', { method: 'GET' }, ElectionListSchema);
    },
    electionDetail(electionId: string): Promise<ElectionDetail> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}`,
        { method: 'GET' },
        ElectionDetailSchema,
      );
    },
    /** POST /elections: `{ electionId, includeOptional, title?, optionLabels? }` (DESIGN 7 step 1). */
    createElection(token: string, request: CreateElectionRequestInput): Promise<ElectionDetail> {
      const body: Record<string, unknown> = { electionId: request.electionId };
      if (request.includeOptional !== undefined) {
        body.includeOptional = request.includeOptional.map((r) => ({
          contestId: r.contestId,
          optionId: r.optionId,
        }));
      }
      // Phase 5a: the election's name and team names (left out: the template's).
      if (request.title !== undefined) body.title = request.title;
      if (request.optionLabels !== undefined) {
        body.optionLabels = request.optionLabels.map((r) => ({
          contestId: r.contestId,
          optionId: r.optionId,
          label: r.label,
        }));
      }
      return county(FEDERAL, '/elections', { method: 'POST', body, token }, ElectionDetailSchema);
    },
    startCeremony(token: string, electionId: string): Promise<ElectionDetail> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/start-ceremony`,
        { method: 'POST', body: {}, token },
        ElectionDetailSchema,
      );
    },
    uploadTrusteeKey(
      token: string,
      electionId: string,
      key: TrusteePublicKeyWire,
    ): Promise<ElectionDetail> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/trustees`,
        {
          method: 'POST',
          body: { trusteeId: key.trusteeId, publicKey: key.publicKey, pok: { ...key.pok } },
          token,
        },
        ElectionDetailSchema,
      );
    },
    finalizeManifest(
      token: string,
      electionId: string,
      window: FinalizeManifestRequest,
    ): Promise<ElectionDetail> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/finalize`,
        { method: 'POST', body: { opensAt: window.opensAt, closesAt: window.closesAt }, token },
        ElectionDetailSchema,
      );
    },
    openElection(token: string, electionId: string): Promise<ElectionDetail> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/open`,
        { method: 'POST', body: {}, token },
        ElectionDetailSchema,
      );
    },
    closeElection(token: string, electionId: string): Promise<ElectionDetail> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/close`,
        { method: 'POST', body: { confirm: true }, token },
        ElectionDetailSchema,
      );
    },

    // ---- every tier: its own view of an election ----
    tierElectionStatus(tierId: string, electionId: string): Promise<TierElectionStatus> {
      return county(
        tierId,
        `/election-status/${id(electionId)}`,
        { method: 'GET' },
        TierElectionStatusSchema,
      );
    },

    // ---- every tier: the demo year (Phase 5a) ----
    /**
     * GET /demo-year: this tier's own view of the year and federal's signed records it stored.
     * Unverified here: lib/demo-year.ts checks the records against the pinned federal key.
     */
    demoYear(tierId: string): Promise<DemoYearStatus> {
      return county(tierId, '/demo-year', { method: 'GET' }, DemoYearStatusSchema);
    },

    // ---- every tier: public counts (DESIGN 11.4, 14) ----
    /** GET /counts[?election=<id>]: registered voters per county (federal: null), ballots. */
    tierCounts(tierId: string, electionId?: string): Promise<TierCounts> {
      const query = electionId === undefined ? '' : `?election=${id(electionId)}`;
      return county(tierId, `/counts${query}`, { method: 'GET' }, TierCountsSchema);
    },

    // ---- the count (Phase 5b) ----
    /** GET federal /elections/:id/count: the signed count basis, the shares, the refused uploads. */
    countView(electionId: string): Promise<CountView> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/count`,
        { method: 'GET' },
        CountViewSchema,
      );
    },
    /** POST /elections/:id/start-count { confirm: true } (admin; CLOSED -> TALLYING). */
    startCount(token: string, electionId: string): Promise<CountView> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/start-count`,
        { method: 'POST', body: { confirm: true }, token },
        CountViewSchema,
      );
    },
    /**
     * POST /elections/:id/shares: one trustee's .shares.json (admin). Only the known fields are
     * copied, so nothing else from the file is ever sent.
     */
    uploadShares(token: string, electionId: string, file: TrusteeSharesFile): Promise<CountView> {
      const body: Record<string, unknown> = {
        format: file.format,
        electionId: file.electionId,
        trusteeId: file.trusteeId,
        basisHash: file.basisHash,
        shares: file.shares.map((s) => ({
          trusteeId: s.trusteeId,
          countyId: s.countyId,
          contestId: s.contestId,
          optionId: s.optionId,
          share: s.share,
          proof: { ...s.proof },
        })),
        createdAt: file.createdAt,
      };
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/shares`,
        { method: 'POST', body, token },
        CountViewSchema,
      );
    },
    /** POST /elections/:id/certify { confirm: true } (admin; TALLYING -> CERTIFIED). */
    certify(token: string, electionId: string): Promise<ElectionDetail> {
      return county(
        FEDERAL,
        `/elections/${id(electionId)}/certify`,
        { method: 'POST', body: { confirm: true }, token },
        ElectionDetailSchema,
      );
    },
    /** GET /results?election=: this tier's signed per-county results (verify them in the browser). */
    tierResults(tierId: string, electionId: string): Promise<TierResults> {
      return county(
        tierId,
        `/results?election=${id(electionId)}`,
        { method: 'GET' },
        TierResultsSchema,
      );
    },
    /** GET /reconcile/summary?election=: this tier's snapshot and roster size per county. */
    reconcileSummary(tierId: string, electionId: string): Promise<ReconcileSummary> {
      return county(
        tierId,
        `/reconcile/summary?election=${id(electionId)}`,
        { method: 'GET' },
        ReconcileSummarySchema,
      );
    },
    /** GET /alerts?election=&county=&limit=500: this tier's reconciler alerts for one county. */
    tierAlerts(tierId: string, electionId: string, countyId: string): Promise<AlertList> {
      return county(
        tierId,
        `/alerts?election=${id(electionId)}&county=${id(countyId)}&limit=500`,
        { method: 'GET' },
        AlertListSchema,
      );
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
