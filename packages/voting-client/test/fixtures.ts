// A fake six-tier world in memory for the voting-client tests: fresh Ed25519 keys for every tier
// (replacing the fixture config's public keys), the configured trustees, a federal-signed manifest
// and lifecycle records up to OPEN, and a stub fetch that routes '/api/<kind>/<id>/...' to
// handlers which sign confirmations with the fake keys. No network, no database.
import {
  bytesToB64u,
  confirmationPayload,
  ed25519Keygen,
  generateTrusteeKey,
  randomBytes,
  sha256,
  SIG_TAGS,
  signTagged,
  utf8Encode,
  verifyConfirmationSignature,
  concatBytes,
  u32be,
} from '@vs/crypto';
import {
  buildElectionRecord,
  buildManifest,
  manifestHash,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
} from '@vs/crypto/election';
import {
  ALIAS_BALLOTS_FORMAT,
  BALLOT_CHECK_FORMAT,
  CastRequestSchema,
  getTier,
  listTiers,
  MY_BALLOT_FORMAT,
  type CastRequestWire,
  type Confirmation,
  type ElectionDetail,
  type ElectionManifest,
  type ElectionRecord,
  type JurisdictionsConfig,
  type SignedConfirmation,
  type SignedElectionRecord,
  type SignedManifest,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { AbortedError, tiersForCounty, type Choices, type VotingClientEnv } from '../src/index.js';

export const ELECTION = 'e1';
export const COUNTY = 'pine'; // state 'aurora', federal 'federal'
export const STATE = 'aurora';
export const FEDERAL = 'federal';
export const ALIAS = 'AAECAwQFBgcICQoLDA0ODw';
export const TOKEN = 'A'.repeat(43);
export const BASE = 'http://tiers.test';
export const T0 = '2026-12-01T00:00:00.000Z';
export const OPENS = '2026-12-01T08:00:00.000Z';
export const CLOSES = '2026-12-31T20:00:00.000Z';
export const PINE_CHOICES: Choices = {
  president: 'rivers',
  'governor-aurora': 'frost',
  'sheriff-pine': 'spruce',
};

// ---- static material, built once per test process ----

const baseCfg: JurisdictionsConfig = structuredClone(loadJurisdictionsConfig(TEST_CONFIG_PATH));
export const SECRETS = new Map<string, Uint8Array>();
for (const tier of listTiers(baseCfg)) {
  const key = ed25519Keygen();
  SECRETS.set(tier.id, key.secretKey);
  const pub = bytesToB64u(key.publicKey);
  if (tier.kind === 'federal') baseCfg.federal.publicKey = pub;
  for (const state of baseCfg.states) {
    if (state.id === tier.id) state.publicKey = pub;
    for (const county of state.counties) if (county.id === tier.id) county.publicKey = pub;
  }
}
export const CFG: JurisdictionsConfig = baseCfg;
export const FEDERAL_SIGNER = signerFromSecretKey(SECRETS.get(FEDERAL)!);

const TRUSTEES = CFG.trustees.map((t) => generateTrusteeKey(ELECTION, t.id).json);

export function makeManifest(over: { closesAt?: string } = {}): ElectionManifest {
  return buildManifest(CFG, {
    electionId: ELECTION,
    opensAt: OPENS,
    closesAt: over.closesAt ?? CLOSES,
    trustees: TRUSTEES,
  });
}
export const MANIFEST = makeManifest();
export const SIGNED_MANIFEST: SignedManifest = signManifest(MANIFEST, FEDERAL_SIGNER);
export const MANIFEST_HASH = manifestHash(MANIFEST);

/** Federal's signed records DRAFT -> ... -> `upTo`. */
export function makeRecords(upTo: 'KEY_CEREMONY' | 'OPEN' | 'CLOSED'): SignedElectionRecord[] {
  const order = ['DRAFT', 'KEY_CEREMONY', 'OPEN', 'CLOSED'];
  const out: SignedElectionRecord[] = [];
  let prev: ElectionRecord | null = null;
  for (const state of order.slice(0, order.indexOf(upTo) + 1)) {
    const record = buildElectionRecord({
      electionId: ELECTION,
      prev,
      at: T0,
      manifestHash: state === 'DRAFT' || state === 'KEY_CEREMONY' ? null : MANIFEST_HASH,
    });
    out.push(signElectionRecord(record, FEDERAL_SIGNER));
    prev = record;
  }
  return out;
}

export function makeDetail(records = makeRecords('OPEN')): ElectionDetail {
  return {
    electionId: ELECTION,
    title: MANIFEST.title,
    includeOptional: [],
    state: records[records.length - 1]!.record.to,
    createdAt: T0,
    updatedAt: T0,
    trustees: TRUSTEES.map((key) => ({ trusteeId: key.trusteeId, key, uploadedAt: T0 })),
    manifest: SIGNED_MANIFEST,
    manifestHash: MANIFEST_HASH,
    records,
  };
}

/** A confirmation signed with a tier's fake key (`signer` defaults to `c.tier`). */
export function signConfirmationAs(c: Confirmation, signer: string = c.tier): SignedConfirmation {
  return {
    confirmation: c,
    signature: bytesToB64u(
      signTagged(SIG_TAGS.confirmation, confirmationPayload(c), SECRETS.get(signer)!),
    ),
  };
}

/** Deterministic bytes for reproducibility tests (never used outside tests). */
export function seededRng(seed: string): (n: number) => Uint8Array {
  let counter = 0;
  return (n: number) => {
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const block = sha256(concatBytes(utf8Encode(seed), u32be(counter++)));
      const take = Math.min(block.length, n - filled);
      out.set(block.subarray(0, take), filled);
      filled += take;
    }
    return out;
  };
}

// ---- the mutable world ----

export interface LoggedRequest {
  tierId: string;
  method: string;
  path: string; // pathname + search after the tier prefix
  body: string | null;
  headers: Record<string, string>;
}

export interface StoredBallot {
  alias: string;
  seq: number;
  tc: string;
  boardSeq: number;
  receivedAt: string;
  request?: CastRequestWire; // the stored cast request (GET /ballots?alias=)
}

export type Override = (req: LoggedRequest) => Response | Promise<Response> | undefined;

export interface World {
  env: VotingClientEnv;
  requests: LoggedRequest[];
  /** Runs before the default handlers; returning a Response replaces them. */
  override: Override | null;
  ballots: Map<string, StoredBallot[]>; // tierId -> stored ballots
  spoiled: Map<string, string[]>; // tierId -> spoiled tcs
  boardSeq: Map<string, number>;
  votingKeys: { credentialId: string; boardSeq: number; ready: boolean }[]; // active last
  keysEver: number;
  /** GET /me/ballot reports the newest key as not ready this many more times. */
  notReadyPolls: number;
  /** POST /me/voting-key/verify answers 503 roster_not_stored. */
  rosterNotStored: boolean;
  countyManifest: SignedManifest;
  detail: ElectionDetail;
  sleeps: number[];
  clock: { now: number };
  alerts: { tierId: string; accused: string }[];
}

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function tierUrl(tierId: string): string {
  const tier = getTier(CFG, tierId);
  return tier.kind === 'federal' ? `${BASE}/api/federal` : `${BASE}/api/${tier.kind}/${tier.id}`;
}

function routeOf(url: string): { tierId: string; path: string } {
  const u = new URL(url);
  const m = /^\/api\/(?:(federal)|(?:state|county)\/([a-z][a-z0-9-]*))(\/.*)?$/.exec(u.pathname);
  if (m === null) throw new Error(`unrouted URL ${url}`);
  return { tierId: m[1] ?? m[2]!, path: `${m[3] ?? ''}${u.search}` };
}

function nextBoardSeq(w: World, tierId: string): number {
  const n = (w.boardSeq.get(tierId) ?? 10) + 1;
  w.boardSeq.set(tierId, n);
  return n;
}

async function defaultHandler(w: World, req: LoggedRequest): Promise<Response> {
  const { tierId, method, path } = req;
  const body = req.body === null ? null : (JSON.parse(req.body) as Record<string, unknown>);
  const authed = req.headers.authorization === `Bearer ${TOKEN}`;
  const now = new Date(w.clock.now).toISOString();

  if (method === 'GET' && path === `/me/ballot?election=${ELECTION}` && tierId === COUNTY) {
    if (!authed) return json(401, { error: 'unauthenticated' });
    const mine = (w.ballots.get(COUNTY) ?? []).filter((b) => b.alias === ALIAS);
    const last = mine.reduce<StoredBallot | null>(
      (a, b) => (a === null || b.seq > a.seq ? b : a),
      null,
    );
    const active = w.votingKeys.slice(-1).map((k) => ({ ...k }));
    if (active.length === 1 && w.notReadyPolls > 0) {
      w.notReadyPolls -= 1;
      active[0]!.ready = false;
    } else if (active.length === 1) {
      w.votingKeys[w.votingKeys.length - 1]!.ready = true;
      active[0]!.ready = true;
    }
    return json(200, {
      format: MY_BALLOT_FORMAT,
      electionId: ELECTION,
      countyId: COUNTY,
      alias: ALIAS,
      nextSeq: (last?.seq ?? 0) + 1,
      lastBallot: last === null ? null : { seq: last.seq, tc: last.tc },
      votingKeys: active,
      votingKeysLeft: 10 - w.keysEver,
      seqLimit: null,
      signedManifest: w.countyManifest,
    });
  }
  if (method === 'GET' && path === `/elections/${ELECTION}` && tierId === FEDERAL) {
    return json(200, w.detail);
  }
  if (method === 'POST' && path === '/me/voting-key/options' && tierId === COUNTY) {
    if (!authed) return json(401, { error: 'unauthenticated' });
    return json(200, {
      challengeId: '0b6f8c1e-7d1a-4c3b-9a55-2f8e4d6c1b70',
      options: {
        challenge: bytesToB64u(randomBytes(32)),
        rp: { name: 'VotingSystem', id: 'localhost' },
        user: { id: 'dXNlcg', name: 'Vote key · Demo', displayName: 'Vote key · Demo' },
      },
    });
  }
  if (method === 'POST' && path === '/me/voting-key/verify' && tierId === COUNTY) {
    if (!authed) return json(401, { error: 'unauthenticated' });
    const response = body?.response as { id: string };
    const boardSeq = nextBoardSeq(w, COUNTY);
    w.keysEver += 1;
    w.votingKeys.push({ credentialId: response.id, boardSeq, ready: !w.rosterNotStored });
    if (w.rosterNotStored) return json(503, { error: 'roster_not_stored', message: 'later' });
    return json(200, {
      electionId: ELECTION,
      countyId: COUNTY,
      credentialId: response.id,
      boardSeq,
      ready: true,
    });
  }
  if (method === 'POST' && path === '/ballots') {
    const parsed = CastRequestSchema.safeParse(body);
    if (!parsed.success) return json(400, { error: 'bad_request' });
    const r = parsed.data;
    const list = w.ballots.get(tierId) ?? [];
    w.ballots.set(tierId, list);
    let stored = list.find((b) => b.tc === r.tc);
    if (stored === undefined) {
      if ((w.spoiled.get(tierId) ?? []).includes(r.tc)) return json(409, { error: 'spoiled' });
      stored = {
        alias: r.alias,
        seq: r.seq,
        tc: r.tc,
        boardSeq: nextBoardSeq(w, tierId),
        receivedAt: now,
        request: r,
      };
      list.push(stored);
    }
    return json(200, signConfirmationAs(confirmationOf(tierId, stored)));
  }
  if (method === 'GET' && path.startsWith('/ballots?')) {
    const q = new URLSearchParams(path.slice('/ballots?'.length));
    const alias = q.get('alias') ?? '';
    const mine = (w.ballots.get(tierId) ?? []).filter((b) => b.alias === alias);
    const newest = mine.reduce<StoredBallot | null>(
      (a, b) => (a === null || b.seq > a.seq ? b : a),
      null,
    );
    const wanted = q.get('seq') === null ? newest?.seq : Number(q.get('seq'));
    const b = mine.find((x) => x.seq === wanted);
    return json(200, {
      format: ALIAS_BALLOTS_FORMAT,
      tier: tierId,
      electionId: q.get('election'),
      countyId: q.get('county'),
      alias,
      newest: newest === null ? null : { seq: newest.seq, tc: newest.tc },
      ballot:
        b?.request === undefined
          ? null
          : { seq: b.seq, tc: b.tc, boardSeq: b.boardSeq, request: b.request },
    });
  }
  if (method === 'POST' && path === '/ballots/spoiled') {
    const tc = String(body?.tc);
    const list = w.spoiled.get(tierId) ?? [];
    w.spoiled.set(tierId, list);
    list.push(tc);
    return json(200, {
      tier: tierId,
      electionId: ELECTION,
      countyId: COUNTY,
      tc,
      boardSeq: nextBoardSeq(w, tierId),
      spoiledAt: now,
    });
  }
  if (method === 'GET' && path.startsWith('/ballots/')) {
    const tc = decodeURIComponent(path.slice('/ballots/'.length));
    const stored = (w.ballots.get(tierId) ?? []).find((b) => b.tc === tc);
    if (stored !== undefined) {
      const newest = (w.ballots.get(tierId) ?? [])
        .filter((b) => b.alias === stored.alias)
        .every((b) => b.seq <= stored.seq);
      return json(200, {
        format: BALLOT_CHECK_FORMAT,
        tier: tierId,
        tc,
        electionId: ELECTION,
        countyId: COUNTY,
        status: newest ? 'active' : 'superseded',
        confirmation: signConfirmationAs(confirmationOf(tierId, stored)),
        boardSeq: stored.boardSeq,
      });
    }
    if ((w.spoiled.get(tierId) ?? []).includes(tc)) {
      return json(200, {
        format: BALLOT_CHECK_FORMAT,
        tier: tierId,
        tc,
        electionId: ELECTION,
        countyId: COUNTY,
        status: 'spoiled',
        confirmation: null,
        boardSeq: 3,
      });
    }
    return json(404, { error: 'not_found' });
  }
  if (method === 'POST' && path === '/alerts/mismatch') {
    const reported = (body?.reported ?? {}) as SignedConfirmation;
    const accused = reported.confirmation.tier;
    const tiers = Object.values(tiersForCounty(CFG, COUNTY));
    const key = getTier(CFG, accused).publicKey!;
    if (
      !tiers.includes(accused) ||
      accused === tierId ||
      !verifyConfirmationSignature(reported.confirmation, reported.signature, key)
    ) {
      return json(400, { error: 'evidence_invalid' });
    }
    w.alerts.push({ tierId, accused });
    return json(200, {
      tier: tierId,
      recorded: true,
      alertId: w.alerts.length,
      boardSeq: nextBoardSeq(w, tierId),
    });
  }
  return json(404, { error: 'not_found' });
}

export function confirmationOf(tierId: string, b: StoredBallot): Confirmation {
  return {
    tier: tierId,
    electionId: ELECTION,
    countyId: COUNTY,
    alias: b.alias,
    seq: b.seq,
    tc: b.tc,
    boardSeq: b.boardSeq,
    receivedAt: b.receivedAt,
  };
}

export function makeWorld(): World {
  const w: World = {
    env: undefined as unknown as VotingClientEnv,
    requests: [],
    override: null,
    ballots: new Map(),
    spoiled: new Map(),
    boardSeq: new Map(),
    votingKeys: [],
    keysEver: 0,
    notReadyPolls: 0,
    rosterNotStored: false,
    countyManifest: SIGNED_MANIFEST,
    detail: makeDetail(),
    sleeps: [],
    clock: { now: Date.parse('2026-12-02T10:00:00.000Z') },
    alerts: [],
  };
  w.env = {
    cfg: CFG,
    tierUrl,
    headers: { origin: 'http://localhost:5173' },
    now: () => w.clock.now,
    sleep: async (ms: number, signal?: AbortSignal) => {
      w.sleeps.push(ms);
      w.clock.now += ms;
      if (signal?.aborted === true) throw new AbortedError();
    },
    fetch: async (url: string, init: RequestInit) => {
      const { tierId, path } = routeOf(url);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      const req: LoggedRequest = {
        tierId,
        method: init.method ?? 'GET',
        path,
        body: typeof init.body === 'string' ? init.body : null,
        headers,
      };
      w.requests.push(req);
      const custom = await w.override?.(req);
      if (custom !== undefined) return custom;
      return defaultHandler(w, req);
    },
  };
  return w;
}

/** Fake WebAuthn: a registration response for a fresh credential id. */
export function fakeCreate(credentialId = bytesToB64u(randomBytes(16)) + 'xyz') {
  return async () => ({
    id: credentialId,
    rawId: credentialId,
    type: 'public-key' as const,
    response: { clientDataJSON: 'eyJ9', attestationObject: 'o2Nm' },
    clientExtensionResults: {},
  });
}

/** Fake WebAuthn: an assertion for `credentialId` (the fake tiers do not check it). */
export function fakeSign(credentialId: string) {
  return async () => ({
    credentialId,
    authenticatorData: 'A'.repeat(50),
    clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0',
    signature: 'MEUCIQ',
  });
}
