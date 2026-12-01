// What the demo prints once everything runs (Phase 4a spec 8.2 step 8): the website, the
// simulator status URL, the tier ports in a compact table, the PostgreSQL port and data folder.
// Never a password, a URL with credentials or a code.
import { listTiers, type JurisdictionsConfig } from '@vs/shared';

export function formatSummary(
  cfg: JurisdictionsConfig,
  o: {
    web: boolean;
    webOrigin: string;
    sim: boolean;
    simPort: number;
    pgPort: number;
    pgDir: string;
  },
): string[] {
  const lines: string[] = [
    '',
    '[demo] VotingSystem demo is running (SIMULATION, not a real election)',
  ];
  lines.push(
    o.web
      ? `[demo]   website:    ${o.webOrigin}/`
      : '[demo]   website:    not started (--no-web); run npm run dev --workspace web',
  );
  lines.push(
    o.sim
      ? `[demo]   simulator:  http://127.0.0.1:${o.simPort}/sim/status`
      : '[demo]   simulator:  not started (--no-sim)',
  );
  lines.push(`[demo]   PostgreSQL: 127.0.0.1:${o.pgPort}, data in ${o.pgDir}`);
  const tiers = listTiers(cfg);
  const federal = tiers.find((t) => t.kind === 'federal');
  if (federal !== undefined) lines.push(`[demo]   federal     ${federal.id}:${federal.devPort}`);
  for (const state of tiers.filter((t) => t.kind === 'state')) {
    const counties = tiers
      .filter((t) => t.kind === 'county' && t.stateId === state.stateId)
      .map((t) => `${t.id}:${t.devPort}`)
      .join('  ');
    lines.push(`[demo]   ${state.id.padEnd(10)}  ${state.id}:${state.devPort}  |  ${counties}`);
  }
  lines.push('[demo] Press Ctrl+C to stop.', '');
  return lines;
}
