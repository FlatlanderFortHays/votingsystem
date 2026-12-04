// A stub six-tier world for the Count job (Phase 5b spec 10.3): every tier has a fresh test key
// (pinned in the world's config), federal publishes a signed manifest (real trustee keys) and
// signed lifecycle records, starts the count (record 5 and a count basis signed with the real
// signCountBasis over real encrypted totals), serves its count view, verifies uploaded shares with
// the real verifyTrusteeShares (refusing a false one as invalid_share, recording the refusal) and
// certifies (record 6). Every tier serves GET /results with result entries signed by its own key
// (decrypted with the real decryptCountyResult once every trustee's shares are in). The trustees'
// `trustee:decrypt` is a stub (`runDecrypt`) that computes real shares with the world's trustee
// secrets and writes the <trustee>.shares.json file, so the simulator's reader checks a real file.
// Switches make tiers lag, refuse, equivocate or never confirm, federal accept a lie or answer
// certify with a 409, for the failure paths.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  addCiphertexts,
  ciphertextFromJson,
  ciphertextToBytes,
  computeDecryptionShare,
  decodeNonIdentityPoint,
  encryptBallot,
  generateTrusteeKey,
  ZERO_CIPHERTEXT,
  type Ciphertext,
  type TrusteeKeyPair,
} from '@vs/crypto/ballot';
import {
  basisShareTargets,
  buildElectionRecord,
  buildManifest,
  countBasisHash,
  decryptCountyResult,
  electionRecordHash,
  manifestHash,
  signCountBasis,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
  verifyTrusteeShares,
} from '@vs/crypto/election';
import {
  bytesToB64u,
  computeEntryHash,
  ed25519Keygen,
  signEntryHash,
  totalsJsonHash,
  totalsToJson,
  type TotalsRow,
} from '@vs/crypto/ledger';
import {
  ballotStyleSpecFromManifest,
  COUNT_BASIS_FORMAT,
  COUNT_VIEW_FORMAT,
  listCounties,
  listTiers,
  listTrustees,
  parseJurisdictionsConfig,
  RESULT_FORMAT,
  RESULTS_FORMAT,
  stateOfCounty,
  TRUSTEE_SHARES_FORMAT,
  type CountBasis,
  type CountBasisCounty,
  type CountRefusal,
  type CountTotals,
  type DecryptionShareWire,
  type ElectionDetail,
  type ElectionManifest,
  type ElectionRecord,
  type ElectionState,
  type JurisdictionsConfig,
  type ResultBody,
  type ResultEntryWire,
  type SignedCountBasis,
  type SignedElectionRecord,
  type SnapshotDigest,
  type TierObservation,
  type TrusteeSharesFile,
} from '@vs/shared';
import {
  SIM_ELECTION_FORMAT,
  SIM_VOTES_FORMAT,
  SimStore,
  type RunDecryptFn,
} from '../src/index.js';
import { fixtureConfig } from './helpers.js';
import { creationOptions } from './vote-world.js';

export const AT = '2026-12-03T10:00:00.000Z';
export const NOW = new Date(AT);
const RP_ID = 'localhost';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const err = (status: number, error: string): Response => json(status, { error });
const b64 = (n: number): string => bytesToB64u(new Uint8Array(32).fill(n));

export interface CountWorldOptions {
  /** Headline choices of the ballots cast per county (default pine: 2 rivers + 1 summit, cedar:
   *  1 summit, harbor: none). Every other contest takes its first option(s). */
  ballots?: Readonly<Record<string, readonly string[]>>;
  /** This county's own database differs (it was stuffed): two of three, the county the odd tier. */
  oddCounty?: string | null;
  /** A follower whose /results reports the basis refused with this reason. */
  refusingTier?: { tierId: string; reason: string } | null;
  /** A follower whose /results reports another accepted basis. */
  equivocatingTier?: string | null;
  /** Followers whose /results never report the basis (always 'none'). */
  silentTiers?: ReadonlySet<string>;
  /** Federal stores any upload without verifying it (a broken federal). */
  acceptLies?: boolean;
  /** Federal answers start-count with 409 followers_closing this many times first. */
  followersClosing?: number;
  /** Federal answers certify with 409 results_missing this many times first. */
  certifyMissing?: number;
  /** Federal answers certify with 409 and this code (after any results_missing). */
  certifyRefusal?: string | null;
  /** runDecrypt's exit code for a trustee (default 0: writes the file). */
  decryptExit?: Readonly<Record<string, number>>;
}

interface WorldElection {
  detail: ElectionDetail;
  records: SignedElectionRecord[];
  trustees: Map<string, TrusteeKeyPair>;
  manifest: ElectionManifest;
  totals: Map<string, CountTotals>;
  ballotCounts: Map<string, number>;
  signedBasis: SignedCountBasis | null;
  basisHash: string | null;
  shares: Map<string, DecryptionShareWire[]>;
  uploadedAt: Map<string, string>;
  refusals: CountRefusal[];
  results: Map<string, ResultEntryWire[]>; // per tier, once every trustee's shares are in
}

export function countWorld(options: CountWorldOptions = {}) {
  const base = structuredClone(fixtureConfig());
  const secrets = new Map<string, Uint8Array>();
  const keyed = (endpoint: { id: string; publicKey: string | null }): void => {
    const k = ed25519Keygen();
    endpoint.publicKey = bytesToB64u(k.publicKey);
    secrets.set(endpoint.id, k.secretKey);
  };
  keyed(base.federal);
  for (const s of base.states) {
    keyed(s);
    for (const c of s.counties) keyed(c);
  }
  const cfg: JurisdictionsConfig = parseJurisdictionsConfig(base);
  const federalId = cfg.federal.id;
  const signer = signerFromSecretKey(secrets.get(federalId) as Uint8Array);
  const tiers = listTiers(cfg);
  const elections = new Map<string, WorldElection>();
  const calls: string[] = [];
  const uploads: { trusteeId: string; status: number }[] = [];
  const decryptCalls: string[] = [];
  let certifyMissing = options.certifyMissing ?? 0;
  let followersClosing = options.followersClosing ?? 0;
  const seqs = new Map<string, number>();
  const ballots = options.ballots ?? { pine: ['rivers', 'rivers', 'summit'], cedar: ['summit'] };

  const advance = (e: WorldElection, manifestHashValue: string | null): ElectionRecord => {
    const prev: ElectionRecord | null = e.records.at(-1)?.record ?? null;
    const record = buildElectionRecord({
      electionId: e.detail.electionId,
      prev,
      at: AT,
      manifestHash: manifestHashValue,
    });
    e.records.push(signElectionRecord(record, signer));
    e.detail.records = [...e.records];
    e.detail.state = record.to;
    return record;
  };

  /** The county's honest totals from the ballots cast (real encryptions, summed). */
  const totalsOf = (electionId: string, manifest: ElectionManifest, countyId: string) => {
    const choices = ballots[countyId] ?? [];
    const style = ballotStyleSpecFromManifest(manifest, countyId);
    const jointKey = decodeNonIdentityPoint(manifest.jointKey);
    const sums = new Map<string, Ciphertext>();
    for (const choice of choices) {
      const picks: Record<string, string[]> = {};
      for (const c of style.contests) {
        picks[c.contestId] =
          c.contestId === 'president'
            ? [choice, ...c.options.filter((o) => o !== choice)].slice(0, c.selections)
            : c.options.slice(0, c.selections);
      }
      const { ballot } = encryptBallot({
        electionId,
        jointKey,
        alias: bytesToB64u(randomBytes(16)),
        style,
        choices: picks,
      });
      for (const contest of ballot.contests) {
        for (const sel of contest.selections) {
          const key = `${contest.contestId}\u0000${sel.optionId}`;
          sums.set(key, addCiphertexts(sums.get(key) ?? ZERO_CIPHERTEXT, ciphertextFromJson(sel)));
        }
      }
    }
    const rows: TotalsRow[] = [...sums.entries()].map(([key, ct]) => {
      const [contestId, optionId] = key.split('\u0000') as [string, string];
      const bytes = ciphertextToBytes(ct);
      return {
        contestId,
        optionId,
        alpha: bytes.alpha,
        beta: bytes.beta,
        ballotCount: choices.length,
      };
    });
    return totalsToJson(electionId, countyId, rows) as CountTotals;
  };

  /** A whole election at federal up to `state` (KEY_CEREMONY .. CERTIFIED). */
  const addElection = (electionId: string, state: ElectionState = 'CLOSED'): WorldElection => {
    const trustees = new Map(
      listTrustees(cfg).map((t) => [t.id, generateTrusteeKey(electionId, t.id)] as const),
    );
    const manifest = buildManifest(cfg, {
      electionId,
      opensAt: AT,
      closesAt: new Date(NOW.getTime() + 7 * 86_400_000).toISOString(),
      trustees: [...trustees.values()].map((k) => k.json),
      includeOptional: [],
    });
    const signedManifest = signManifest(manifest, signer);
    const hash = manifestHash(manifest);
    const e: WorldElection = {
      detail: {
        electionId,
        title: cfg.ballotTemplate.title,
        includeOptional: [],
        state: 'DRAFT',
        createdAt: AT,
        updatedAt: AT,
        trustees: listTrustees(cfg).map((t) => ({ trusteeId: t.id, key: null, uploadedAt: null })),
        manifest: signedManifest,
        manifestHash: hash,
        records: [],
      },
      records: [],
      trustees,
      manifest,
      totals: new Map(),
      ballotCounts: new Map(),
      signedBasis: null,
      basisHash: null,
      shares: new Map(),
      uploadedAt: new Map(),
      refusals: [],
      results: new Map(),
    };
    for (const c of listCounties(cfg)) {
      e.totals.set(c.id, totalsOf(electionId, manifest, c.id));
      e.ballotCounts.set(c.id, (ballots[c.id] ?? []).length);
    }
    elections.set(electionId, e);
    advance(e, null); // DRAFT
    advance(e, null); // KEY_CEREMONY
    if (state === 'KEY_CEREMONY') return e;
    advance(e, hash); // OPEN
    if (state === 'OPEN') return e;
    advance(e, hash); // CLOSED
    if (state === 'CLOSED') return e;
    startCount(e);
    if (state === 'TALLYING') return e;
    for (const t of listTrustees(cfg)) storeShares(e, t.id, honestShares(e, t.id));
    advance(e, hash); // CERTIFIED
    return e;
  };

  const digestOf = (e: WorldElection, countyId: string, odd: boolean): SnapshotDigest => {
    const totals = e.totals.get(countyId) as CountTotals;
    const n = e.ballotCounts.get(countyId) ?? 0;
    return {
      ballotCount: odd ? n + 5 : n,
      submissionCount: odd ? n + 5 : n,
      activeSetHash: odd ? b64(7) : b64(8),
      submissionSetHash: odd ? b64(7) : b64(9),
      totalsHash: odd ? b64(6) : bytesToB64u(totalsJsonHash(totals)),
    };
  };

  /** Record 5 and the count basis, as federal's start-count does. */
  const startCount = (e: WorldElection): void => {
    const record5 = advance(e, e.detail.manifestHash);
    const counties: CountBasisCounty[] = e.manifest.ballotStyles.map((s) => {
      const countyId = s.countyId;
      const odd = options.oddCounty === countyId;
      const tiersOf = [countyId, stateOfCounty(cfg, countyId), federalId];
      const observations = (['county', 'state', 'federal'] as const).map(
        (role, i): TierObservation => ({
          role,
          tier: tiersOf[i] as string,
          status: 'ok',
          digest: digestOf(e, countyId, odd && role === 'county'),
          asOf: AT,
          detail: null,
        }),
      ) as [TierObservation, TierObservation, TierObservation];
      return {
        countyId,
        observations,
        outcome: odd ? 'two_of_three' : 'agreed',
        oddTier: odd ? countyId : null,
        reason: null,
        agreed: digestOf(e, countyId, false),
        totals: e.totals.get(countyId) as CountTotals,
      };
    });
    const basis: CountBasis = {
      format: COUNT_BASIS_FORMAT,
      electionId: e.detail.electionId,
      manifestHash: e.detail.manifestHash as string,
      tallyingRecordHash: electionRecordHash(record5),
      at: record5.at,
      counties,
    };
    e.signedBasis = signCountBasis(basis, signer);
    e.basisHash = countBasisHash(basis);
  };

  /** A trustee's honest shares for every target of the basis (target order). */
  const honestShares = (e: WorldElection, trusteeId: string): DecryptionShareWire[] => {
    const basis = e.signedBasis?.basis;
    const key = e.trustees.get(trusteeId);
    if (basis === undefined || key === undefined) throw new Error('no basis or trustee');
    const jointKey = decodeNonIdentityPoint(e.manifest.jointKey);
    return basisShareTargets(basis).map((t) =>
      computeDecryptionShare({
        electionId: e.detail.electionId,
        jointKey,
        trusteeId,
        secret: key.secret,
        countyId: t.countyId,
        contestId: t.contestId,
        optionId: t.optionId,
        ciphertext: t.ciphertext,
      }),
    );
  };

  const storeShares = (e: WorldElection, trusteeId: string, shares: DecryptionShareWire[]) => {
    e.shares.set(trusteeId, shares);
    e.uploadedAt.set(trusteeId, AT);
    if (listTrustees(cfg).every((t) => e.shares.has(t.id))) publishResults(e);
  };

  /** Every tier's signed result entries (its scope), once every trustee's shares are in. */
  const publishResults = (e: WorldElection): void => {
    const basis = e.signedBasis?.basis;
    if (basis === undefined || e.basisHash === null) return;
    const all = [...e.shares.values()].flat();
    for (const tier of tiers) {
      const secret = secrets.get(tier.id) as Uint8Array;
      const entries: ResultEntryWire[] = [];
      for (const countyId of tier.scope) {
        const county = basis.counties.find((c) => c.countyId === countyId);
        if (county === undefined) continue;
        const odd = county.oddTier === tier.id;
        const own = digestOf(e, countyId, odd);
        const body: ResultBody = odd
          ? {
              format: RESULT_FORMAT,
              electionId: e.detail.electionId,
              countyId,
              tier: tier.id,
              basisHash: e.basisHash,
              status: 'disputed',
              totalsHash: own.totalsHash,
              ballotCount: own.ballotCount,
              contests: null,
              reason: 'totals_differ',
            }
          : {
              format: RESULT_FORMAT,
              electionId: e.detail.electionId,
              countyId,
              tier: tier.id,
              basisHash: e.basisHash,
              status: 'counted',
              totalsHash: own.totalsHash,
              ballotCount: own.ballotCount,
              contests: decryptCountyResult({
                electionId: e.detail.electionId,
                manifest: e.manifest,
                basis,
                countyId,
                shares: all,
              }),
              reason: null,
            };
        const seq = (seqs.get(tier.id) ?? 10) + 1;
        seqs.set(tier.id, seq);
        const prevHash = randomBytes(32);
        const entryHash = computeEntryHash({ prevHash, seq, entryType: 'result', body });
        entries.push({
          seq,
          prevHash: bytesToB64u(prevHash),
          entryType: 'result',
          body,
          entryHash: bytesToB64u(entryHash),
          sig: bytesToB64u(signEntryHash(entryHash, secret)),
          createdAt: AT,
        });
      }
      e.results.set(tier.id, entries);
    }
  };

  const countView = (e: WorldElection) => ({
    format: COUNT_VIEW_FORMAT,
    electionId: e.detail.electionId,
    state: e.detail.state,
    basis: e.signedBasis,
    basisHash: e.basisHash,
    basisBoardSeq: e.signedBasis === null ? null : 7,
    trustees: listTrustees(cfg).map((t, i) => ({
      trusteeId: t.id,
      shares: e.shares.get(t.id) ?? null,
      uploadedAt: e.uploadedAt.get(t.id) ?? null,
      boardSeq: e.shares.has(t.id) ? 20 + i : null,
    })),
    refusals: e.refusals,
  });

  const results = (tierId: string, electionId: string): Response => {
    const tier = tiers.find((t) => t.id === tierId);
    if (tier === undefined) return err(404, 'not_found');
    const e = elections.get(electionId);
    const none = { status: 'none', basisHash: null, reason: null, detail: null, checks: [] };
    let basis: Record<string, unknown> = none;
    let entries: ResultEntryWire[] = [];
    if (e !== undefined && e.basisHash !== null) {
      if (options.silentTiers?.has(tierId)) {
        basis = none;
      } else if (options.refusingTier?.tierId === tierId) {
        basis = {
          status: 'refused',
          basisHash: e.basisHash,
          reason: options.refusingTier.reason,
          detail: 'stub',
          checks: [],
        };
      } else if (options.equivocatingTier === tierId) {
        basis = { status: 'accepted', basisHash: b64(3), reason: null, detail: null, checks: [] };
      } else {
        basis = {
          status: 'accepted',
          basisHash: e.basisHash,
          reason: null,
          detail: null,
          checks: [],
        };
        entries = e.results.get(tierId) ?? [];
      }
    }
    return json(200, {
      format: RESULTS_FORMAT,
      tier: tierId,
      kind: tier.kind,
      electionId,
      state: e?.detail.state ?? null,
      basis,
      shares: [],
      results: entries,
    });
  };

  const followerStatus = (tierId: string, electionId: string): Response => {
    const e = elections.get(electionId);
    const record = e?.records.at(-1);
    if (e === undefined || record === undefined) {
      return json(200, {
        tier: tierId,
        electionId,
        state: null,
        manifestHash: null,
        lastRecord: null,
        lastRecordBoardSeq: null,
        updatedAt: null,
      });
    }
    return json(200, {
      tier: tierId,
      electionId,
      state: record.record.to,
      manifestHash: e.detail.manifestHash,
      lastRecord: record,
      lastRecordBoardSeq: 1,
      updatedAt: AT,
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
    const isFederal = tierId === federalId;

    // ---- the federal admin's passkey and session (accepted without WebAuthn checks: a stub) ----
    if (isFederal && method === 'POST' && path === '/passkeys/register/options') {
      return json(200, {
        challengeId: randomUUID(),
        role: 'admin',
        via: 'bootstrap_code',
        options: creationOptions('federal-admin'),
      });
    }
    if (isFederal && method === 'POST' && path === '/passkeys/register/verify') {
      const response = body.response as { id: string };
      return json(200, {
        credentialId: response.id,
        role: 'admin',
        via: 'bootstrap_code',
        boardSeq: 1,
      });
    }
    if (isFederal && method === 'POST' && path === '/login/options') {
      return json(200, {
        challengeId: randomUUID(),
        options: { challenge: b64(2).slice(0, 43), rpId: RP_ID },
      });
    }
    if (isFederal && method === 'POST' && path === '/login/verify') {
      return json(200, {
        token: b64(4),
        session: {
          role: 'admin',
          countyId: federalId,
          label: 'federal-admin',
          createdAt: AT,
          expiresAt: AT,
          idleExpiresAt: AT,
        },
      });
    }

    if (method === 'GET' && path === '/results') {
      return results(tierId, url.searchParams.get('election') ?? '');
    }
    const status = /^\/election-status\/([a-z0-9-]+)$/.exec(path);
    if (method === 'GET' && status !== null && !isFederal) {
      return followerStatus(tierId, status[1] as string);
    }
    if (!isFederal) return err(404, 'not_found');

    const one = /^\/elections\/([a-z0-9-]+)$/.exec(path);
    if (method === 'GET' && one !== null) {
      const e = elections.get(one[1] as string);
      return e === undefined ? err(404, 'unknown_election') : json(200, e.detail);
    }
    const m = /^\/elections\/([a-z0-9-]+)\/([a-z-]+)$/.exec(path);
    const e = m === null ? undefined : elections.get(m[1] as string);
    if (m === null) return err(404, 'not_found');
    if (e === undefined) return err(404, 'unknown_election');
    switch (`${method} ${m[2]}`) {
      case 'GET count':
        return json(200, countView(e));
      case 'POST start-count':
        if (body.confirm !== true) return err(400, 'bad_request');
        if (e.detail.state !== 'CLOSED') return err(409, 'invalid_state');
        if (followersClosing > 0) {
          followersClosing -= 1;
          return err(409, 'followers_closing');
        }
        startCount(e);
        return json(201, countView(e));
      case 'POST shares': {
        const file = body as unknown as TrusteeSharesFile;
        const reply = (s: number, r: Response): Response => {
          uploads.push({ trusteeId: file.trusteeId, status: s });
          return r;
        };
        if (e.detail.state !== 'TALLYING') return reply(409, err(409, 'invalid_state'));
        if (e.shares.has(file.trusteeId)) return reply(409, err(409, 'shares_exist'));
        const basis = e.signedBasis?.basis;
        if (basis === undefined) return reply(409, err(409, 'invalid_state'));
        if (options.acceptLies !== true) {
          const check = verifyTrusteeShares({
            electionId: e.detail.electionId,
            manifest: e.manifest,
            basis,
            trusteeId: file.trusteeId,
            shares: file.shares,
          });
          if (!check.ok) {
            if (check.reason === 'invalid_share') {
              e.refusals.push({
                trusteeId: file.trusteeId,
                countyId: check.countyId as string,
                contestId: check.contestId as string,
                optionId: check.optionId as string,
                reason: 'invalid_share',
                at: AT,
              });
              return reply(400, err(400, 'invalid_share'));
            }
            return reply(400, err(400, check.reason));
          }
        }
        storeShares(e, file.trusteeId, file.shares);
        return reply(201, json(201, countView(e)));
      }
      case 'POST certify': {
        if (body.confirm !== true) return err(400, 'bad_request');
        if (e.detail.state !== 'TALLYING') return err(409, 'invalid_state');
        if (certifyMissing > 0) {
          certifyMissing -= 1;
          return err(409, 'results_missing');
        }
        if (options.certifyRefusal != null) return err(409, options.certifyRefusal);
        if (!listTrustees(cfg).every((t) => e.shares.has(t.id))) {
          return err(409, 'shares_missing');
        }
        advance(e, e.detail.manifestHash);
        return json(200, e.detail);
      }
      default:
        return err(404, 'not_found');
    }
  };

  /** trustee:decrypt as a stub: real shares from the world's trustee secret, written to --out. */
  const runDecrypt: RunDecryptFn = async (argv) => {
    const arg = (name: string): string => {
      const i = argv.indexOf(name);
      const v = i >= 0 ? argv[i + 1] : undefined;
      if (v === undefined) throw new Error(`no ${name}`);
      return v;
    };
    const trusteeId = basename(arg('--share')).replace(/\.share\.json$/, '');
    decryptCalls.push(trusteeId);
    const exit = options.decryptExit?.[trusteeId] ?? 0;
    if (exit !== 0) return exit;
    const out = arg('--out');
    const electionId = basename(out);
    const e = elections.get(electionId);
    if (e === undefined || e.basisHash === null) return 1;
    const file: TrusteeSharesFile = {
      format: TRUSTEE_SHARES_FORMAT,
      electionId,
      trusteeId,
      basisHash: e.basisHash,
      shares: honestShares(e, trusteeId),
      createdAt: AT,
    };
    await writeFile(join(out, `${trusteeId}.shares.json`), JSON.stringify(file) + '\n', {
      flag: 'wx',
    });
    return 0;
  };

  /**
   * sim-data for the simulator: the index and election file of every election in `ids`, votes
   * files with the simulator's own tally (`tally`: county -> headline option -> count, plus
   * `untallied`), and each trustee's (placeholder) share file in its trustee folder.
   */
  const seed = async (
    dataDir: string,
    trusteesDir: string,
    ids: readonly string[],
    tally: Readonly<
      Record<string, { counts: Readonly<Record<string, number>>; untallied?: number }>
    > = {},
    o: { shareFiles?: boolean } = {},
  ): Promise<void> => {
    const store = new SimStore(dataDir);
    await store.openState('test-instance', NOW);
    const teams = [
      { optionId: 'rivers', label: 'Alex Rivers' },
      { optionId: 'summit', label: 'Blair Summit' },
    ];
    const entries = ids.map((electionId, i) => ({
      electionId,
      createdAt: new Date(NOW.getTime() - (ids.length - i) * 60_000).toISOString(),
      title: cfg.ballotTemplate.title,
      year: 2026,
      teams,
      includeOptional: [],
    }));
    for (const entry of entries) {
      await store.writeElection({ format: SIM_ELECTION_FORMAT, ...entry, contests: [] });
      for (const [countyId, t] of Object.entries(tally)) {
        await store.writeVotes({
          format: SIM_VOTES_FORMAT,
          electionId: entry.electionId,
          countyId,
          turnoutPct: 70,
          voters: [],
          tally: { president: { ...t.counts } },
          untallied: t.untallied ?? 0,
        });
      }
      if (o.shareFiles !== false) {
        const dir = join(trusteesDir, entry.electionId);
        await mkdir(dir, { recursive: true });
        for (const t of listTrustees(cfg)) {
          await writeFile(join(dir, `${t.id}.share.json`), '{"placeholder":true}\n');
        }
      }
    }
    await store.writeIndex(entries);
    await store.flush();
  };

  return {
    cfg,
    fetch: fetchStub,
    runDecrypt,
    calls,
    uploads,
    decryptCalls,
    elections,
    addElection,
    seed,
    startCount: (id: string) => startCount(elections.get(id) as WorldElection),
    uploadHonest: (id: string, trusteeId: string) => {
      const e = elections.get(id) as WorldElection;
      storeShares(e, trusteeId, honestShares(e, trusteeId));
    },
  };
}

export type CountWorld = ReturnType<typeof countWorld>;
