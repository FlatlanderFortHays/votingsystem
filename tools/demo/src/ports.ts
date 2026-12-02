// Port checks before anything starts (Phase 4a spec 8.2 step 2): every tier's dev port, the
// simulator, the PostgreSQL port, the web dev server (dev) and the front proxy (hosted) must be free
// on 127.0.0.1, or the demo stops with a message naming the busy port.
import { createServer } from 'node:net';
import { listTiers, type JurisdictionsConfig } from '@vs/shared';

export interface PortUse {
  port: number;
  label: string;
}

/** The ports the demo will bind, in a fixed order (tiers in listTiers order). */
export function demoPorts(
  cfg: JurisdictionsConfig,
  o: {
    pgPort: number;
    simPort: number;
    sim: boolean;
    web: boolean;
    webPort: number;
    /** Hosted mode's front proxy (hosting spec 2.2 step 3); null or absent: none. */
    proxyPort?: number | null;
  },
): PortUse[] {
  const out: PortUse[] = [{ port: o.pgPort, label: 'PostgreSQL' }];
  for (const t of listTiers(cfg)) out.push({ port: t.devPort, label: `tier ${t.id}` });
  if (o.sim) out.push({ port: o.simPort, label: 'simulator' });
  if (o.web) out.push({ port: o.webPort, label: 'web dev server' });
  if (o.proxyPort !== undefined && o.proxyPort !== null) {
    out.push({ port: o.proxyPort, label: 'front proxy' });
  }
  return out;
}

/** Same port twice in the plan (e.g. --pg-port equal to a tier's port). */
export function duplicatePorts(uses: readonly PortUse[]): string[] {
  const seen = new Map<number, string>();
  const problems: string[] = [];
  for (const u of uses) {
    const other = seen.get(u.port);
    if (other !== undefined) {
      problems.push(`port ${u.port} is used by both ${other} and ${u.label}`);
    } else {
      seen.set(u.port, u.label);
    }
  }
  return problems;
}

/** Whether something already listens on 127.0.0.1:port. */
export function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(true));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.close(() => resolve(false));
    });
  });
}

export async function busyPorts(uses: readonly PortUse[]): Promise<PortUse[]> {
  const busy: PortUse[] = [];
  for (const u of uses) if (await portInUse(u.port)) busy.push(u);
  return busy;
}
