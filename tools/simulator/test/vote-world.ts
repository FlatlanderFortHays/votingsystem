// A stub six-tier world for Simulate voting and Close voting (Phase 4b spec 6.5): a federal with a
// fresh test key that publishes signed manifests and lifecycle records (the real buildManifest /
// signManifest / buildElectionRecord), the federal admin's and the registrars' passkey and login
// routes, voter logins at the counties, an empty registrar queue (for the automatic simulated
// registrar) and every follower's /election-status. Phase 5a: every tier's GET /demo-year
// (federal's signed year records; a follower holds the ones it "applied"), federal's GET /elections
// list and POST /demo-year (Start next year, with federal's refusals), and v2 sim-data (voters
// registered per year, election files with a name, year and teams). The ballot flow itself is NOT
// here: the tests inject a runVote stub, as @vs/voting-client's own tests cover the flow and the
// integrator's e2e runs the real one against real tiers.
import { randomBytes, randomUUID } from 'node:crypto';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/server';
import { generateTrusteeKey } from '@vs/crypto/ballot';
import {
  buildDemoYearRecord,
  buildElectionRecord,
  buildManifest,
  manifestHash,
  signDemoYearRecord,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
} from '@vs/crypto/election';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import {
  calendarYear,
  DEMO_YEAR_STATUS_FORMAT,
  listCountyIds,
  listTiers,
  listTrustees,
  parseJurisdictionsConfig,
  SIM_VOTER_IDENTITY_OFFSET,
  type SignedDemoYearRecord,
  type ElectionDetail,
  type ElectionRecord,
  type ElectionState,
  type JurisdictionsConfig,
  type SignedElectionRecord,
} from '@vs/shared';
import { VirtualAuthenticator, type PersistedCredential } from '@vs/virtual-authenticator';
import { SIM_ELECTION_FORMAT, SimStore, type SimVoter } from '../src/index.js';
import { fixtureConfig, WEB_ORIGIN } from './helpers.js';

export const NOW = new Date('2026-12-02T10:00:00.000Z');
const RP_ID = 'localhost';

export interface WorldElection {
  detail: ElectionDetail;
  records: SignedElectionRecord[];
}

export interface VoteWorldOptions {
  /** Followers whose /election-status stays at OPEN after a close. */
  lagging?: ReadonlySet<string>;
  /** Followers that report CLOSED with a record signed by another key. */
  forged?: ReadonlySet<string>;
  /** Federal's DEMO_YEAR_ENABLED (default true). */
  demoYearEnabled?: boolean;
  /** Followers that never apply a new year record (their /demo-year stays behind). */
  yearLagging?: ReadonlySet<string>;
  /** Followers whose /demo-year shows the new year with a record signed by another key. */
  yearForged?: ReadonlySet<string>;
  /** Federal answers POST /demo-year with this 409 code instead of signing. */
  refuseYear?: string;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const err = (status: number, error: string): Response => json(status, { error });
const b64 = (n: number): string => bytesToB64u(new Uint8Array(32).fill(n));

/** A fresh software passkey for the dev web identity, exported (SECRET in a real sim-data). */
export function makeCredential(): PersistedCredential {
  const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
  va.createCredential(creationOptions('voter'));
  const [c] = va.exportCredentials();
  if (c === undefined) throw new Error('no credential');
  return c;
}

export function creationOptions(name: string): PublicKeyCredentialCreationOptionsJSON {
  return {
    challenge: b64(1).slice(0, 43),
    rp: { name: 'VotingSystem', id: RP_ID },
    user: { id: 'dXNlcg', name, displayName: name },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  };
}

export function voteWorld(options: VoteWorldOptions = {}) {
  const keys = ed25519Keygen();
  const signer = signerFromSecretKey(keys.secretKey);
  const otherSigner = signerFromSecretKey(ed25519Keygen().secretKey);
  const base = structuredClone(fixtureConfig());
  base.federal.publicKey = bytesToB64u(keys.publicKey);
  const cfg: JurisdictionsConfig = parseJurisdictionsConfig(base);
  const elections = new Map<string, WorldElection>();
  const calls: string[] = [];
  /** credential id -> who logs in with it */
  const principals = new Map<string, { tierId: string; role: 'admin' | 'registrar' | 'voter' }>();
  /** session token -> { county, login credential id } (voters only) */
  const voterTokens = new Map<string, { countyId: string; credentialId: string }>();
  const at = (): string => NOW.toISOString();
  /** Federal's stored year records (ascending) and which followers applied which. */
  const yearRecords: SignedDemoYearRecord[] = [];
  const yearEnabled = options.demoYearEnabled ?? true;

  const demoYearStatus = (tierId: string): Response => {
    const isFed = tierId === cfg.federal.id;
    let records = yearRecords;
    if (!isFed && options.yearLagging?.has(tierId)) records = [];
    if (!isFed && options.yearForged?.has(tierId)) {
      records = yearRecords.map((r) => signDemoYearRecord(r.record, otherSigner));
    }
    const cal = calendarYear(NOW);
    const newest = yearEnabled ? (records.at(-1)?.record.year ?? null) : null;
    return json(200, {
      format: DEMO_YEAR_STATUS_FORMAT,
      tier: tierId,
      enabled: yearEnabled,
      calendarYear: cal,
      currentYear: Math.max(cal, newest ?? cal),
      records,
    });
  };
  /** Federal signs a year record (as POST /demo-year would), for tests that set the year. */
  const startYear = (year: number): void => {
    yearRecords.push(signDemoYearRecord(buildDemoYearRecord({ year, at: at() }), signer));
  };

  const advance = (e: WorldElection, manifest: string | null, with_ = signer): void => {
    const prev: ElectionRecord | null = e.records.at(-1)?.record ?? null;
    const record = buildElectionRecord({
      electionId: e.detail.electionId,
      prev,
      at: at(),
      manifestHash: manifest,
    });
    e.records.push(signElectionRecord(record, with_));
    e.detail.records = [...e.records];
    e.detail.state = record.to;
  };

  /**
   * A whole election at federal up to `state` (DRAFT .. CLOSED), as the admin would make it. With
   * `year`, a version 2 manifest for that year (Phase 5a); else a version 1 manifest (2026's).
   */
  const addElection = (
    electionId: string,
    state: ElectionState = 'OPEN',
    v2?: { year: number },
  ): WorldElection => {
    const e: WorldElection = {
      detail: {
        electionId,
        title: cfg.ballotTemplate.title,
        includeOptional: [],
        state: 'DRAFT',
        createdAt: at(),
        updatedAt: at(),
        trustees: listTrustees(cfg).map((t) => ({ trusteeId: t.id, key: null, uploadedAt: null })),
        manifest: null,
        manifestHash: null,
        records: [],
      },
      records: [],
    };
    elections.set(electionId, e);
    advance(e, null); // DRAFT
    if (state === 'DRAFT') return e;
    advance(e, null); // KEY_CEREMONY
    const trustees = listTrustees(cfg).map((t) => generateTrusteeKey(electionId, t.id).json);
    const manifest = buildManifest(cfg, {
      electionId,
      opensAt: at(),
      closesAt: new Date(NOW.getTime() + 7 * 86_400_000).toISOString(),
      trustees,
      includeOptional: [],
      ...(v2 !== undefined ? { year: v2.year } : {}),
    });
    e.detail.manifest = signManifest(manifest, signer);
    e.detail.manifestHash = manifestHash(manifest);
    if (state === 'KEY_CEREMONY') return e;
    advance(e, e.detail.manifestHash); // OPEN
    if (state === 'OPEN') return e;
    advance(e, e.detail.manifestHash); // CLOSED
    return e;
  };

  /** Federal's records no longer verify (one record re-signed by another key). */
  const corrupt = (electionId: string): void => {
    const e = elections.get(electionId);
    if (e === undefined) throw new Error('no such election');
    const last = e.records.pop();
    if (last === undefined) throw new Error('no records');
    e.records.push(signElectionRecord(last.record, otherSigner));
    e.detail.records = [...e.records];
  };

  const followerStatus = (tierId: string, electionId: string): Response => {
    const e = elections.get(electionId);
    const empty = {
      tier: tierId,
      electionId,
      state: null,
      manifestHash: null,
      lastRecord: null,
      lastRecordBoardSeq: null,
      updatedAt: null,
    };
    if (e === undefined) return json(200, empty);
    let record = e.records.at(-1);
    if (options.lagging?.has(tierId)) record = e.records.find((r) => r.record.to === 'OPEN');
    if (record === undefined) return json(200, empty);
    if (options.forged?.has(tierId)) record = signElectionRecord(record.record, otherSigner);
    return json(200, {
      tier: tierId,
      electionId,
      state: record.record.to,
      manifestHash: e.detail.manifestHash,
      lastRecord: record,
      lastRecordBoardSeq: 1,
      updatedAt: at(),
    });
  };

  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, tierId = '', ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    const method = init?.method ?? 'GET';
    const body =
      init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push(`${tierId} ${method} ${path}`);
    const isFederal = tierId === cfg.federal.id;

    // ---- passkeys and sessions (accepted without WebAuthn checks: a stub) ----
    if (method === 'POST' && path === '/passkeys/register/options') {
      return json(200, {
        challengeId: randomUUID(),
        role: isFederal ? 'admin' : 'registrar',
        via: 'bootstrap_code',
        options: creationOptions(`${tierId}-actor`),
      });
    }
    if (method === 'POST' && path === '/passkeys/register/verify') {
      const response = body.response as { id: string };
      principals.set(response.id, { tierId, role: isFederal ? 'admin' : 'registrar' });
      return json(200, {
        credentialId: response.id,
        role: isFederal ? 'admin' : 'registrar',
        via: 'bootstrap_code',
        boardSeq: 1,
      });
    }
    if (method === 'POST' && path === '/login/options') {
      return json(200, {
        challengeId: randomUUID(),
        options: { challenge: b64(2).slice(0, 43), rpId: RP_ID },
      });
    }
    if (method === 'POST' && path === '/login/verify') {
      const id = (body.response as { id: string }).id;
      const who = principals.get(id);
      if (who === undefined || who.tierId !== tierId) return err(401, 'login_failed');
      const token = bytesToB64u(new Uint8Array(randomBytes(32)));
      if (who.role === 'voter') voterTokens.set(token, { countyId: tierId, credentialId: id });
      return json(200, {
        token,
        session: {
          role: who.role,
          countyId: tierId,
          label: `${tierId}-${who.role}`,
          createdAt: at(),
          expiresAt: at(),
          idleExpiresAt: at(),
        },
      });
    }

    // ---- the automatic simulated registrar: nothing to approve ----
    if (method === 'GET' && path === '/registrar/queue') {
      return json(200, { countyId: tierId, submitted: [], recent: [] });
    }

    const status = /^\/election-status\/([a-z0-9-]+)$/.exec(path);
    if (method === 'GET' && status !== null && !isFederal) {
      return followerStatus(tierId, status[1] as string);
    }
    if (method === 'GET' && path === '/demo-year') return demoYearStatus(tierId);
    if (!isFederal) return err(404, 'not_found');

    // ---- federal: Start next year and the election list ----
    if (method === 'POST' && path === '/demo-year') {
      if (body.confirm !== true) return err(400, 'bad_request');
      if (!yearEnabled) return err(409, 'demo_year_disabled');
      if (options.refuseYear !== undefined) return err(409, options.refuseYear);
      if ([...elections.values()].some((e) => e.detail.state === 'OPEN')) {
        return err(409, 'election_open');
      }
      const cal = calendarYear(NOW);
      const current = Math.max(cal, yearRecords.at(-1)?.record.year ?? cal);
      if (body.year !== current + 1) return err(409, 'demo_year_not_next');
      startYear(body.year as number);
      return demoYearStatus(tierId);
    }
    if (method === 'GET' && path === '/elections') {
      return json(200, {
        tier: tierId,
        elections: [...elections.values()].map((e) => ({
          electionId: e.detail.electionId,
          state: e.detail.state,
          manifestHash: e.detail.manifestHash,
          createdAt: e.detail.createdAt,
          updatedAt: e.detail.updatedAt,
        })),
      });
    }

    // ---- federal elections ----
    const one = /^\/elections\/([a-z0-9-]+)$/.exec(path);
    if (method === 'GET' && one !== null) {
      const e = elections.get(one[1] as string);
      return e === undefined ? err(404, 'unknown_election') : json(200, e.detail);
    }
    const close = /^\/elections\/([a-z0-9-]+)\/close$/.exec(path);
    if (method === 'POST' && close !== null) {
      const e = elections.get(close[1] as string);
      if (e === undefined) return err(404, 'unknown_election');
      if (body.confirm !== true) return err(400, 'bad_request');
      if (e.detail.state !== 'OPEN') return err(409, 'wrong_state');
      advance(e, e.detail.manifestHash);
      return json(200, e.detail);
    }
    return err(404, 'not_found');
  };

  /**
   * Writes sim-data for the simulator: the popularity file of every election in `elections`
   * (createdAt in the given order, oldest first), and `enrolled[county]` enrolled simulated voters
   * per county whose passkeys this world accepts. Returns each county's voters.
   */
  const seed = async (
    dataDir: string,
    input: {
      elections: readonly string[];
      enrolled: Readonly<Record<string, number>>;
      /** The election files' year (default 2026). */
      year?: number;
      /** The year each county's voters are registered for (default 2026). */
      voterYear?: Readonly<Record<string, number>>;
      shares?: Readonly<Record<string, Readonly<Record<string, Record<string, number>>>>>;
    },
  ): Promise<Map<string, SimVoter[]>> => {
    const store = new SimStore(dataDir);
    await store.openState('test-instance', NOW);
    for (const [i, electionId] of input.elections.entries()) {
      await store.writeElection({
        format: SIM_ELECTION_FORMAT,
        electionId,
        createdAt: new Date(NOW.getTime() - (input.elections.length - i) * 60_000).toISOString(),
        title: cfg.ballotTemplate.title,
        year: input.year ?? 2026,
        teams: [
          { optionId: 'rivers', label: 'Alex Rivers' },
          { optionId: 'summit', label: 'Blair Summit' },
        ],
        includeOptional: [],
        contests: Object.entries(input.shares ?? {}).map(([contestId, counties]) => ({
          contestId,
          national: { rivers: 50, summit: 50 },
          counties: { ...counties },
        })),
      });
    }
    const out = new Map<string, SimVoter[]>();
    for (const countyId of listCountyIds(cfg)) {
      const voters = Array.from({ length: input.enrolled[countyId] ?? 0 }, (_, k) =>
        enrolledVoter(countyId, k, input.voterYear?.[countyId] ?? 2026),
      );
      await store.writeVoters(countyId, voters);
      out.set(countyId, voters);
    }
    await store.flush();
    return out;
  };

  /**
   * One enrolled simulated voter whose login passkey this world accepts, registered for `year`
   * (default 2026).
   */
  const enrolledVoter = (countyId: string, k: number, year = 2026): SimVoter => {
    const credential = makeCredential();
    principals.set(credential.credentialId, { tierId: countyId, role: 'voter' });
    return {
      k,
      identityIndex: SIM_VOTER_IDENTITY_OFFSET + k,
      credential,
      registrations: [
        {
          year,
          applicationId: randomUUID(),
          statusToken: b64(5),
          status: 'registered',
          reason: null,
          updatedAt: at(),
        },
      ],
    };
  };

  return {
    cfg,
    fetch: fetchStub,
    calls,
    elections,
    addElection,
    corrupt,
    seed,
    enrolledVoter,
    voterTokens,
    principals,
    yearRecords,
    startYear,
    followers: listTiers(cfg).filter((t) => t.kind !== 'federal'),
  };
}

export type VoteWorld = ReturnType<typeof voteWorld>;
