// Request logs never carry an alias, a tracking code or a voting key (DESIGN 10.1; Phase 4b spec
// 4.13): those can sit in a path (GET /ballots/:tc) or a query string (GET /roster?after=<alias>,
// GET /ballots?alias=). One function for the tiers' request logs and the front proxy's log lines:
// the path keeps every segment except long base64url-like ones (22+ characters: a 16-byte alias,
// a 32-byte tc, a credential id), which become ':redacted', and the query string is dropped.
const SECRETISH_SEGMENT_RE = /^[A-Za-z0-9_-]{22,}$/;

export function redactLoggedUrl(url: string): string {
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q);
  const redacted = path
    .split('/')
    .map((segment) => (SECRETISH_SEGMENT_RE.test(segment) ? ':redacted' : segment))
    .join('/');
  return q < 0 ? redacted : `${redacted}?…`;
}
