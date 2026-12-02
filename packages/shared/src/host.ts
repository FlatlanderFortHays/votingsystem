// The hosted demo (hosting spec 2, 3): `npm run host` runs the whole demo on one Linux server and
// publishes it through ONE tunnel hostname, the API origin. Behind it a front proxy on a loopback
// port maps the same paths the Vite dev server proxies (DESIGN 3), plus /healthz. The website at the
// production origin calls the API origin directly (cross-origin, CORS for that origin only). The API
// origin itself is never in the repo: the Pages build gets it from VITE_VS_API_ORIGIN. Browser-safe.
import { z } from 'zod';
import { CountSchema, IsoTimestampSchema } from './primitives.js';

/** The front proxy's default loopback port (outside the fixed 8600-8635, 8690 and 8700). */
export const HOST_PROXY_DEFAULT_PORT = 8790;

/** Path prefixes the front proxy forwards (the tier prefix is stripped; /sim is kept as is). */
export const HOST_PATHS = {
  federal: '/api/federal', // -> federal, prefix stripped
  statePrefix: '/api/state/', // + <stateId> -> that state, prefix and id stripped
  countyPrefix: '/api/county/', // + <countyId> -> that county, prefix and id stripped
  sim: '/sim', // -> the simulator, path unchanged
  health: '/healthz', // the proxy's own health answer
} as const;

export const HOST_HEALTH_FORMAT = 'vs-host-health/v1';

/**
 * GET /healthz (hosting spec 2.6): the proxy's cached view of what is behind it, refreshed in the
 * background (never on demand, so it cannot be used to make the server do work). HTTP 200 when
 * status is 'ok', 503 otherwise. Holds no host details, ports, versions or secrets.
 */
export const HostHealthSchema = z
  .strictObject({
    format: z.literal(HOST_HEALTH_FORMAT),
    // starting: no check finished yet; ok: every tier healthy, the simulator answers (or is off)
    // and storage is not low; degraded: anything else
    status: z.enum(['starting', 'ok', 'degraded']),
    tiers: z.strictObject({ healthy: CountSchema, total: CountSchema }),
    simulator: z.enum(['ok', 'down', 'off']),
    // The hosted data folder's storage guard: low = too little free disk or too much data, so
    // the proxy refuses every POST (503 storage_full) until the operator resets; off = no guard.
    storage: z.enum(['ok', 'low', 'off']),
    checkedAt: IsoTimestampSchema.nullable(), // null while starting
  })
  .refine((h) => h.tiers.healthy <= h.tiers.total, { path: ['tiers', 'healthy'] })
  .refine((h) => (h.status === 'starting') === (h.checkedAt === null), { path: ['checkedAt'] })
  .refine((h) => !(h.status === 'ok' && h.storage === 'low'), { path: ['storage'] });

/**
 * The `error` codes the front proxy itself answers with (bodies `{ error, message? }`, JSON,
 * no-store, CORS for the production origin). Anything else came from the tier or the simulator.
 */
export const FrontProxyErrorCodeSchema = z.enum([
  'bad_request', // 400: malformed request line, URL or path (traversal, encoded slash, too long)
  'client_ip_required', // 400: no single valid cf-connecting-ip header
  'not_found', // 404: no route for this path
  'method_not_allowed', // 405: only GET, POST and OPTIONS (GET only for /healthz)
  'request_timeout', // 408: the request body did not arrive in time
  'payload_too_large', // 413: body over the route's limit
  'expectation_failed', // 417: an Expect header
  'rate_limited', // 429 + retry-after: the client's request budget, or too many in flight
  'upstream_unavailable', // 502: the tier or simulator refused the connection or broke it
  'sim_unavailable', // 503: the proxy runs without a simulator
  'busy', // 503: the proxy's global in-flight (or body-reading) cap
  'storage_full', // 503: the storage guard refuses every POST (GET still works)
  'upstream_timeout', // 504: no complete answer in time
]);

export type HostHealth = z.infer<typeof HostHealthSchema>;
export type FrontProxyErrorCode = z.infer<typeof FrontProxyErrorCodeSchema>;
