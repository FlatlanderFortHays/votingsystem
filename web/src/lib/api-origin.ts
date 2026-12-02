// The API origin of the hosted demo (hosting spec 5.1): the one tunnel hostname behind which the
// front proxy serves /api/federal, /api/state/<id>, /api/county/<id> and /sim. It reaches the
// Cloudflare Pages build only through the build-time variable VITE_VS_API_ORIGIN (set in the Pages
// project, production environment only), so the real hostname is never committed. Unset: the site
// behaves as before (tiers "not deployed", no API or /sim request).
// No imports at all: vite.config.ts imports this file by relative path.

export const API_ORIGIN_ENV = 'VITE_VS_API_ORIGIN';

export class ApiOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiOriginError';
  }
}

// The example uses the runbook's placeholder, not the tests' api.example.test, so a search of
// web/dist for a configured origin finds it only when the build really carries it.
function refuse(value: string): never {
  throw new ApiOriginError(
    `${API_ORIGIN_ENV} must be an https origin such as https://<api-host> (no path, query, ` +
      `credentials or trailing slash); got ${JSON.stringify(value)}`,
  );
}

/**
 * undefined or '' -> null (not deployed). Otherwise the value must equal `new URL(v).origin`
 * exactly, with protocol https:, no credentials, path '/', no query and no fragment: so no
 * trailing slash, no default port, a lower-case host and no surrounding whitespace. Anything else
 * is an ApiOriginError naming the variable and the value.
 */
export function parseApiOrigin(value: string | undefined): string | null {
  if (value === undefined || value === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse(value);
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.origin !== value
  ) {
    return refuse(value);
  }
  return url.origin;
}

/** The build-time placeholder in web/public/_headers. */
const CONNECT_SRC_PLACEHOLDER = "connect-src 'self' https:";
// The placeholder as a whole directive value: followed by ';', whitespace or the end of the line,
// never by more of a source (so an already rewritten "https://..." does not count).
const CONNECT_SRC_RE = /connect-src 'self' https:(?=;|\s|$)/gm;

/**
 * Rewrites the single "connect-src 'self' https:" of the _headers text to
 * "connect-src 'self' <apiOrigin>", or "connect-src 'self'" when apiOrigin is null. Throws an
 * ApiOriginError unless the placeholder occurs exactly once.
 */
export function rewriteConnectSrc(headersText: string, apiOrigin: string | null): string {
  const count = headersText.match(CONNECT_SRC_RE)?.length ?? 0;
  if (count !== 1) {
    throw new ApiOriginError(
      `_headers must contain "${CONNECT_SRC_PLACEHOLDER}" exactly once (found ${count})`,
    );
  }
  const replacement = apiOrigin === null ? "connect-src 'self'" : `connect-src 'self' ${apiOrigin}`;
  return headersText.replace(CONNECT_SRC_RE, replacement);
}
