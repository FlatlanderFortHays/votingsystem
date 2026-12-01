// First-run setup (DESIGN 20; Phase 4a spec 7.2): the simulator's own accounts, the federal
// election admin and one registrar per county, each a separate software passkey. An account
// already in sim-data is restored and logged in; a missing one is enrolled with a fresh one-time
// bootstrap code from the callback (the same codes `npm run admin:bootstrap` prints) and its
// passkey is saved to sim-data at once. A login the tier refuses fails setup (no silent
// re-bootstrap). Codes and session tokens are never logged, returned or saved.
import { listCountyIds, type SimSetupResult } from '@vs/shared';
import type { VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  ActorSession,
  enrollWithCode,
  newAuthenticator,
  WrongSessionError,
  type ExpectedSession,
} from './actors.js';
import { forEachLimited, type SimContext } from './context.js';
import { SimJobError, throwIfAborted } from './errors.js';
import type { JobControl } from './jobs.js';
import type { SimActorFile, SimStateFile } from './store.js';
import { TierError } from './tiers.js';

const SETUP_CONCURRENCY = 4;

interface ActorSpec {
  tierId: string;
  label: string; // for messages: "the federal admin", "the dallas registrar"
  expected: ExpectedSession;
  stored(state: SimStateFile): SimActorFile | null;
  save(state: SimStateFile, actor: SimActorFile): void;
  code(): Promise<string>;
  attach(session: ActorSession): void;
  loggedIn(): boolean;
}

function adminSpec(sim: SimContext): ActorSpec {
  const tierId = sim.cfg.federal.id;
  return {
    tierId,
    label: 'the federal election admin',
    expected: { role: 'admin' },
    stored: (state) => state.admin,
    save: (state, actor) => {
      state.admin = actor;
    },
    code: () => {
      if (sim.bootstrap === null) throw bootstrapUnavailable();
      return sim.bootstrap.admin();
    },
    attach: (session) => {
      sim.admin = session;
    },
    loggedIn: () => sim.admin?.loggedIn === true,
  };
}

function registrarSpec(sim: SimContext, countyId: string): ActorSpec {
  return {
    tierId: countyId,
    label: `the ${countyId} registrar`,
    expected: { role: 'registrar', countyId },
    stored: (state) => state.registrars[countyId] ?? null,
    save: (state, actor) => {
      state.registrars[countyId] = actor;
    },
    code: () => {
      if (sim.bootstrap === null) throw bootstrapUnavailable();
      return sim.bootstrap.registrar(countyId);
    },
    attach: (session) => {
      sim.registrars.set(countyId, session);
    },
    loggedIn: () => sim.registrars.get(countyId)?.loggedIn === true,
  };
}

function bootstrapUnavailable(): SimJobError {
  return new SimJobError(
    'bootstrap_unavailable',
    "the simulator's accounts are not in sim-data and no bootstrap codes are available",
  );
}

/** Tier answers during setup: unreachable stays tier_unreachable, a refusal is setup_failed. */
function setupError(spec: ActorSpec, error: unknown, what: string): unknown {
  if (error instanceof TierError && error.code === 'tier_unreachable') return error;
  if (error instanceof TierError) {
    return new SimJobError(
      'setup_failed',
      `${spec.tierId} refused ${what} for ${spec.label} (${error.status ?? '?'} ${error.errorCode ?? 'error'})`,
    );
  }
  if (error instanceof WrongSessionError) {
    return new SimJobError(
      'setup_failed',
      `${spec.tierId}: ${spec.label} got a session of the wrong role`,
    );
  }
  return error;
}

async function setupActor(
  sim: SimContext,
  state: SimStateFile,
  spec: ActorSpec,
  signal: AbortSignal,
): Promise<void> {
  if (spec.loggedIn()) return;
  throwIfAborted(signal);
  const stored = spec.stored(state);
  let va: VirtualAuthenticator;
  if (stored !== null) {
    try {
      va = newAuthenticator(sim.web, stored.credentials);
    } catch {
      throw new SimJobError(
        'sim_data_invalid',
        `sim-data file ${sim.store.statePath} is invalid (fields: ${spec.tierId} credentials)`,
      );
    }
  } else {
    let code: string;
    try {
      code = await spec.code();
    } catch (error) {
      if (error instanceof SimJobError) throw error;
      // The callback's own error may name a database URL: never pass it on.
      throw new SimJobError('setup_failed', `could not get a bootstrap code for ${spec.label}`);
    }
    va = newAuthenticator(sim.web);
    try {
      await enrollWithCode(sim.client, spec.tierId, va, code, signal);
    } catch (error) {
      throw setupError(spec, error, 'the bootstrap enrollment');
    }
    // Save the passkey before anything else can fail: the code is spent now.
    spec.save(state, { credentials: va.exportCredentials() });
    await sim.store.writeState(state);
    sim.log('info', 'simulator account enrolled', { tier: spec.tierId, role: spec.expected.role });
  }
  const session = new ActorSession(sim.client, spec.tierId, va, spec.expected);
  try {
    await session.login(signal);
  } catch (error) {
    throw setupError(spec, error, 'the login');
  }
  spec.attach(session);
}

export interface SetupNeeds {
  admin: boolean;
  registrars: boolean;
}

export function setupReady(
  sim: SimContext,
  needs: SetupNeeds = { admin: true, registrars: true },
): boolean {
  if (needs.admin && sim.admin?.loggedIn !== true) return false;
  if (needs.registrars) {
    for (const c of listCountyIds(sim.cfg)) {
      if (sim.registrars.get(c)?.loggedIn !== true) return false;
    }
  }
  return true;
}

/**
 * Logs in (enrolling first where needed) every actor in `needs` that has no session yet. Tries
 * every actor, then throws the first failure.
 */
export async function runSetup(
  sim: SimContext,
  control: JobControl,
  needs: SetupNeeds = { admin: true, registrars: true },
): Promise<SimSetupResult> {
  const specs: ActorSpec[] = [];
  if (needs.admin) specs.push(adminSpec(sim));
  if (needs.registrars) for (const c of listCountyIds(sim.cfg)) specs.push(registrarSpec(sim, c));
  const pending = specs.filter((s) => !s.loggedIn());
  if (pending.length > 0) {
    control.progress({ step: 'Setting up the simulator accounts', done: 0, total: pending.length });
    const state = await sim.store.openState(sim.instanceId, sim.now());
    let done = 0;
    let firstError: { error: unknown } | null = null;
    await forEachLimited(pending, SETUP_CONCURRENCY, async (spec) => {
      try {
        await setupActor(sim, state, spec, control.signal);
      } catch (error) {
        firstError ??= { error };
        const code =
          error instanceof SimJobError || error instanceof TierError ? error.code : 'internal';
        sim.log('warn', 'simulator account not ready', { tier: spec.tierId, code });
      }
      done += 1;
      control.progress({ done });
    });
    await sim.store.flush();
    throwIfAborted(control.signal);
    if (firstError !== null) throw (firstError as { error: unknown }).error;
  }
  const registrars = listCountyIds(sim.cfg).filter((c) => sim.registrars.get(c)?.loggedIn === true);
  return { kind: 'setup', admin: sim.admin?.loggedIn === true, registrars: registrars.length };
}
