// Hosted mode's pure pieces (`npm run host`, hosting spec 2.2, 2.8): the root refusal, the summary
// and the one ready line. Nothing here prints a password, a code, a URL with credentials or any
// hostname but 127.0.0.1 and the config's public web origin.
import { HOST_PATHS, listTiers, type JurisdictionsConfig } from '@vs/shared';

export const ROOT_REFUSAL =
  '[demo] hosted mode refuses to run as root: run it as its own non-root user (embedded PostgreSQL refuses root too)';

/** True when the process runs as root (POSIX uid 0). Windows has no getuid: never root here. */
export function runsAsRoot(getuid: (() => number) | undefined = process.getuid): boolean {
  return getuid?.() === 0;
}

export interface HostedSummaryInput {
  proxyPort: number;
  webOrigin: string; // the production origin: CORS and passkeys
  simPort: number;
  pgPort: number;
  pgDir: string;
  visitorRateMultiplier: number;
}

export function formatHostedSummary(cfg: JurisdictionsConfig, o: HostedSummaryInput): string[] {
  const proxy = `http://127.0.0.1:${o.proxyPort}`;
  const lines: string[] = [
    '',
    '[demo] VotingSystem hosted demo is running (SIMULATION, not a real election)',
    `[demo]   front proxy: ${proxy} (point the tunnel here); health: ${proxy}${HOST_PATHS.health}`,
    `[demo]   forwards:    ${HOST_PATHS.federal}, ${HOST_PATHS.statePrefix}<id>, ${HOST_PATHS.countyPrefix}<id>, ${HOST_PATHS.sim}; everything else 404`,
    `[demo]   web origin:  ${o.webOrigin} (CORS and passkeys)`,
    `[demo]   simulator:   127.0.0.1:${o.simPort}, public mode`,
    `[demo]   visitors:    rate-limit multiplier ${o.visitorRateMultiplier}`,
    `[demo]   PostgreSQL:  127.0.0.1:${o.pgPort}, data in ${o.pgDir}`,
  ];
  const tiers = listTiers(cfg);
  const federal = tiers.find((t) => t.kind === 'federal');
  if (federal !== undefined) lines.push(`[demo]   federal      ${federal.id}:${federal.devPort}`);
  for (const state of tiers.filter((t) => t.kind === 'state')) {
    const counties = tiers
      .filter((t) => t.kind === 'county' && t.stateId === state.stateId)
      .map((t) => `${t.id}:${t.devPort}`)
      .join('  ');
    lines.push(`[demo]   ${state.id.padEnd(11)}  ${state.id}:${state.devPort}  |  ${counties}`);
  }
  lines.push('[demo] Stop with Ctrl+C or SIGTERM.', '');
  return lines;
}

/** The single line a supervisor (or a smoke script) waits for. */
export function hostedReadyLine(proxyPort: number, tierCount: number): string {
  return `[demo] ready (hosted): front proxy on http://127.0.0.1:${proxyPort}, ${tierCount} tiers, simulator in public mode`;
}

// PostgreSQL's own log (review F2-ops): under systemd the hosted demo must say why its database
// failed. Only lines about the server itself pass (FATAL, PANIC, a backend killed by a signal, a
// full disk, out of memory); never ERROR, STATEMENT or DETAIL lines, which can quote query values
// (an applicant's details in a constraint violation). Every line still goes through the password
// redactor, and is cut to 300 characters.
const POSTGRES_LOG_KEEP_RE =
  /\b(?:FATAL|PANIC)\b|terminated by signal|No space left on device|out of memory|database system (?:is shut down|was interrupted)/;

/** The line as '[postgres] ...' when the hosted demo prints it, else null. */
export function hostedPostgresLogLine(line: string): string | null {
  if (!POSTGRES_LOG_KEEP_RE.test(line)) return null;
  if (/\b(?:STATEMENT|DETAIL):/.test(line)) return null;
  return `[postgres] ${line.slice(0, 300)}`;
}
