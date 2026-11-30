// Typed client for the county routes of spec §9.1 and §9.2. Every response is validated with the
// shared zod schema; every non-2xx becomes an ApiError. Nothing here logs request or response data.
import {
  ApplicationCreatedSchema,
  ApplicationStatusViewSchema,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  OkSchema,
  PasskeyListSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  SessionViewSchema,
  VoterRegistrationViewSchema,
  type ApplicationCreated,
  type ApplicationStatusView,
  type AuthenticationResponseJson,
  type IdentityInput,
  type JurisdictionsConfig,
  type LoginOptionsResponse,
  type LoginVerifyResponse,
  type Ok,
  type PasskeyList,
  type PasskeyRegisterOptionsResponse,
  type PasskeyRegisterVerifyResponse,
  type RegistrarActionResponse,
  type RegistrarQueue,
  type RegistrarRejectReason,
  type RegistrationResponseJson,
  type SessionView,
  type VoterRegistrationView,
} from '@vs/shared';
import { tierBaseUrl, type ApiMode } from './tiers.js';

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
interface Schema<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

interface CallOptions {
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

async function send<T>(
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
  mode: ApiMode;
  fetch?: FetchLike;
}

export type RegisterOptionsAuth = { enrollmentCode: string } | { token: string };

/** One typed function per county route. Base URLs come from tierBaseUrl (dev proxy or publicUrl). */
export function createApiClient(options: ApiClientOptions) {
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const county = <T>(countyId: string, path: string, opts: CallOptions, schema: Schema<T>) =>
    // tierBaseUrl may throw TierNotDeployedError; inside the async chain it becomes a rejection.
    Promise.resolve().then(() =>
      send(fetchFn, `${tierBaseUrl(options.cfg, countyId, options.mode)}${path}`, opts, schema),
    );
  const id = (applicationId: string) => encodeURIComponent(applicationId);

  return {
    // ---- applicant (public) ----
    submitApplication(countyId: string, identity: IdentityInput): Promise<ApplicationCreated> {
      return county(
        countyId,
        '/applications',
        { method: 'POST', body: { countyId, identity } },
        ApplicationCreatedSchema,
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
    passkeyRegisterOptions(
      countyId: string,
      auth: RegisterOptionsAuth,
    ): Promise<PasskeyRegisterOptionsResponse> {
      const opts: CallOptions =
        'enrollmentCode' in auth
          ? { method: 'POST', body: { enrollmentCode: auth.enrollmentCode } }
          : { method: 'POST', body: {}, token: auth.token };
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
        { method: 'POST', body: {}, token },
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
        { method: 'POST', body: {}, token },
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
        { method: 'POST', body: { identityReverified: true }, token },
        RegistrarActionResponseSchema,
      );
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
