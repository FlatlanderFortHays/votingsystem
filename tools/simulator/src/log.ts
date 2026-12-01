// The simulator's log (DESIGN 20): one "[sim] message k=v" line per event. Messages are fixed texts
// and data holds ids, counts and error codes only: never PII, enrollment or bootstrap codes,
// session or status tokens, or key material. Callers pass only such values; this sink also drops
// anything that is not a primitive, so an object can never be dumped into a log line.

export type SimLogLevel = 'info' | 'warn' | 'error';

export type SimLog = (
  level: SimLogLevel,
  message: string, // a fixed text; never PII, codes, tokens or secrets
  data?: Record<string, string | number | boolean | null>, // ids, counts and error codes only
) => void;

const SAFE_VALUE_RE = /^[A-Za-z0-9_.:/-]{0,120}$/;

/** `k=v` pairs; a value that is not a short id-like token is replaced by '?'. */
export function formatLogData(data: Record<string, string | number | boolean | null> = {}): string {
  return Object.entries(data)
    .map(([k, v]) => {
      if (v === null || typeof v === 'number' || typeof v === 'boolean') return `${k}=${String(v)}`;
      return `${k}=${typeof v === 'string' && SAFE_VALUE_RE.test(v) ? v : '?'}`;
    })
    .join(' ');
}

export function formatLogLine(
  message: string,
  data?: Record<string, string | number | boolean | null>,
): string {
  const tail = formatLogData(data);
  return tail.length > 0 ? `[sim] ${message} ${tail}` : `[sim] ${message}`;
}

/** The default sink: info on stdout, warn and error on stderr. */
export const consoleSimLog: SimLog = (level, message, data) => {
  const line = formatLogLine(message, data);
  if (level === 'info') console.log(line);
  else console.error(line);
};
