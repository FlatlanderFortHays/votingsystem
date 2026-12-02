// POST /sim/become-registrar and /sim/become-admin (hosting spec 4.4): anyone using the demo can
// act as a county registrar or the federal election admin. Each request makes a NEW principal at
// that tier with a one-time bootstrap code, through the demo process's grant callback (the same
// mechanism as `npm run admin:bootstrap`). The code goes only into that HTTP answer: never into
// the status, a job view, a log line or a file. Every later action of the new account is recorded
// by the tiers under its principal id (application_events, election_admin_actions, the board's
// credential_enroll entry), and the simulator logs each grant with that id.
//
// Grants run one at a time, so the cap SIM_GRANTS_TOTAL (per data folder, both modes) is exact.
// The counts are kept in sim-data/grants.json; a file that cannot be read fails closed (no grants
// until the demo is reset).
import {
  EnrollmentCodeSchema,
  listCountyIds,
  SIM_GRANT_FORMAT,
  SIM_GRANTS_TOTAL,
  SimBecomeAdminRequestSchema,
  SimBecomeRegistrarRequestSchema,
  UuidSchema,
  type JurisdictionsConfig,
  type SimAccessGrant,
  type SimAccessSummary,
} from '@vs/shared';
import type { AccessGrant, AccessGrants } from './context.js';
import type { SimLimitName, SimLimits } from './limits.js';
import type { SimLog } from './log.js';
import { parseBody, SimHttpError } from './server.js';
import { SIM_GRANTS_FILE_FORMAT, SimDataError, type SimStore } from './store.js';

const GRANT_LIMITS: readonly SimLimitName[] = ['grantsPerClient', 'grantsGlobal'];

export type GrantRole = 'registrar' | 'admin';

export interface AccessDeps {
  cfg: JurisdictionsConfig;
  access: AccessGrants | null;
  store: SimStore;
  log: SimLog;
  /** Public mode only: the per-client and global limits. null in local mode. */
  limits: SimLimits | null;
}

const internalError = (): SimHttpError =>
  new SimHttpError(500, 'internal', 'could not create the account');

export class AccessGranter {
  readonly #deps: AccessDeps;
  #registrar: Record<string, number> = {};
  #admin = 0;
  /** grants.json could not be read: no grants until a reset (fail closed). */
  #broken = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(deps: AccessDeps) {
    this.#deps = deps;
  }

  /** Reads sim-data/grants.json (missing: zeros; unreadable or invalid: fail closed). */
  async load(): Promise<void> {
    try {
      const file = await this.#deps.store.readGrants();
      if (file !== null) {
        this.#registrar = { ...file.registrar };
        this.#admin = file.admin;
      }
    } catch (error) {
      if (!(error instanceof SimDataError)) throw error;
      this.#broken = true;
      this.#deps.log('warn', 'sim-data could not be read', { code: 'sim_data_invalid' });
    }
  }

  #total(): number {
    return Object.values(this.#registrar).reduce((a, b) => a + b, 0) + this.#admin;
  }

  summary(): SimAccessSummary {
    const registrarGrants = Object.values(this.#registrar).reduce((a, b) => a + b, 0);
    return {
      available: this.#deps.access !== null,
      registrarGrants,
      adminGrants: this.#admin,
      remaining: this.#broken ? 0 : Math.max(0, SIM_GRANTS_TOTAL - registrarGrants - this.#admin),
    };
  }

  /** POST /sim/become-registrar. `client`: the limits' key (public) or null (local). */
  becomeRegistrar(
    body: unknown,
    client: string | null,
    clientTag: string,
  ): Promise<SimAccessGrant> {
    this.#peek(client);
    const { countyId } = parseBody(SimBecomeRegistrarRequestSchema, body);
    if (!listCountyIds(this.#deps.cfg).includes(countyId)) {
      throw new SimHttpError(400, 'unknown_county', `${countyId} is not a county here`);
    }
    return this.#grant('registrar', countyId, client, clientTag);
  }

  /** POST /sim/become-admin. */
  becomeAdmin(body: unknown, client: string | null, clientTag: string): Promise<SimAccessGrant> {
    this.#peek(client);
    parseBody(SimBecomeAdminRequestSchema, body);
    return this.#grant('admin', this.#deps.cfg.federal.id, client, clientTag);
  }

  #peek(client: string | null): void {
    if (client !== null) this.#deps.limits?.peek(client, GRANT_LIMITS);
  }

  #grant(
    role: GrantRole,
    tierId: string,
    client: string | null,
    clientTag: string,
  ): Promise<SimAccessGrant> {
    const access = this.#deps.access;
    if (access === null) {
      return Promise.reject(
        new SimHttpError(503, 'grants_unavailable', 'this simulator cannot create accounts'),
      );
    }
    const run = async (): Promise<SimAccessGrant> => {
      // Again inside the queue: concurrent requests of one client passed the first peek together.
      this.#peek(client);
      if (this.#broken || this.#total() >= SIM_GRANTS_TOTAL) {
        throw new SimHttpError(
          409,
          'grant_limit',
          `this demo hands out at most ${SIM_GRANTS_TOTAL} registrar and admin accounts; the operator can reset it`,
        );
      }
      let result: AccessGrant;
      try {
        result = role === 'admin' ? await access.admin() : await access.registrar(tierId);
      } catch {
        // Never the error's text: it may hold a database URL.
        this.#deps.log('warn', 'grant failed', { role, tier: tierId });
        throw internalError();
      }
      if (
        !UuidSchema.safeParse(result.principalId).success ||
        !EnrollmentCodeSchema.safeParse(result.code).success ||
        !(result.expiresAt instanceof Date) ||
        Number.isNaN(result.expiresAt.getTime())
      ) {
        this.#deps.log('warn', 'grant failed', { role, tier: tierId });
        throw internalError();
      }
      if (role === 'admin') this.#admin += 1;
      else this.#registrar[tierId] = (this.#registrar[tierId] ?? 0) + 1;
      try {
        await this.#deps.store.writeGrants({
          format: SIM_GRANTS_FILE_FORMAT,
          registrar: { ...this.#registrar },
          admin: this.#admin,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        this.#deps.log('warn', 'grants file not written', {
          code: typeof code === 'string' ? code : 'write_failed',
        });
      }
      if (client !== null) this.#deps.limits?.hit(client, GRANT_LIMITS);
      this.#deps.log('info', 'access granted', {
        role,
        tier: tierId,
        principalId: result.principalId,
        client: clientTag,
      });
      return {
        format: SIM_GRANT_FORMAT,
        role,
        tierId,
        principalId: result.principalId,
        code: result.code,
        expiresAt: result.expiresAt.toISOString(),
      };
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => undefined);
    return next;
  }
}
