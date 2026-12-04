// The election follow loop (Phase 3 spec 10, 16.2): a state or county pulls federal's election list
// and details, verifies every record and the manifest against the federal key PINNED in its config,
// and applies new records strictly in sequence and forward-only, each as its own board entry.
// Refusals: forged, tampered, regressed, replayed, gapped and unchained records; forged or
// inconsistent manifests (THREAT_MODEL S15: a trustee key without a valid proof of knowledge);
// equivocation (record_conflict, manifest_conflict). Nothing refused is ever written.
// Phase 4a: the manifest's contests must be the ballot template with some subset of the optional
// options removed (an included optional option is accepted; an extra, relabelled, reordered or
// missing required option is contests_mismatch), and its trustees are config.trustees.
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { encodePoint, mulBase, randomScalar } from '@vs/crypto/ballot';
import {
  electionRecordHash,
  signElectionRecord,
  signManifest,
  verifyElectionRecordSignature,
} from '@vs/crypto/election';
import {
  getTier,
  listTrustees,
  parseJurisdictionsConfig,
  SignedElectionRecordSchema,
  type ElectionManifest,
  type ManifestContest,
  type JurisdictionsConfig,
  type SignedManifest,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { createBoardStore, createTierContext, parseServerEnv } from '../../src/index.js';
import {
  createElectionFollowExtension,
  readElectionHead,
  runElectionSync,
  type ElectionSyncReport,
} from '../../src/lifecycle/index.js';
import { withPublicKeys } from '../helpers/fixtures.js';
import {
  boardSummary,
  ELECTION_ID,
  errorLogs,
  FederalSim,
  identityOf,
  lifecycleCounts,
  resign,
  startFollower,
  startStubFederal,
  testIdentities,
  type Follower,
  type StubFederal,
} from './helpers.js';

const FULL_OPEN_BOARD: [string, string | null][] = [
  ['state_change', 'DRAFT'],
  ['state_change', 'KEY_CEREMONY'],
  ['manifest', null],
  ['state_change', 'OPEN'],
];

describe('election follow loop', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const { cfg, identities } = testIdentities();
  const federalKey = identityOf(identities, 'federal');
  const auroraKey = identityOf(identities, 'aurora');
  let stub: StubFederal;
  let follower: Follower | null = null;

  before(async () => {
    stub = await startStubFederal();
  });
  after(async () => {
    await follower?.close();
    await stub?.close();
  });
  afterEach(async () => {
    await follower?.close();
    follower = null;
    stub.details.clear();
    stub.forceState = null;
    stub.unlisted.clear();
    stub.fail = null;
    stub.yearRecords = [];
    stub.yearStatus = undefined;
    stub.calls.length = 0;
  });

  const fresh = async (
    db: 'state' | 'county' = 'state',
    options: { cfg?: JurisdictionsConfig; env?: Record<string, string> } = {},
  ): Promise<Follower> => {
    await follower?.close();
    const input: Parameters<typeof startFollower>[0] = {
      db,
      cfg: options.cfg ?? cfg,
      identities,
      federalPort: () => stub.port,
    };
    if (options.env) input.env = options.env;
    follower = await startFollower(input);
    return follower;
  };
  const sync = (f: Follower): Promise<ElectionSyncReport> =>
    runElectionSync({ ctx: f.ctx, peers: f.ctx.peers });
  const serve = (detail: unknown, id = ELECTION_ID): void => {
    stub.details.set(id, detail);
  };
  const sim = (): FederalSim => new FederalSim(cfg, federalKey);
  /** Applies `sim`'s current records and manifest to the follower (a clean pass). */
  const catchUp = async (f: Follower, s: FederalSim): Promise<void> => {
    serve(s.detail());
    const r = await sync(f);
    assert.deepEqual(r.refused, [], JSON.stringify(r.refused));
  };
  const stateOf = async (f: Follower) => (await readElectionHead(f.pool, ELECTION_ID))?.state;
  const assertRefused = (
    r: ElectionSyncReport,
    f: Follower,
    expected: { what: string; reason: string; seq?: number | null },
  ): void => {
    const hit = r.refused.find((x) => x.what === expected.what && x.reason === expected.reason);
    assert.ok(hit, `expected ${expected.what}/${expected.reason} in ${JSON.stringify(r.refused)}`);
    if (expected.seq !== undefined) assert.equal(hit.seq, expected.seq);
    assert.ok(
      errorLogs(f.logs).some((l) => l.data?.['reason'] === expected.reason),
      `an error log carries ${expected.reason}`,
    );
  };

  // ---- applying ----

  it('applies the full chain in one pass, in federal board order', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    serve(s.detail());
    const r = await sync(f);
    assert.equal(r.reachable, true);
    assert.deepEqual(r.refused, []);
    assert.deepEqual(r.applied, [
      { electionId: ELECTION_ID, records: 3, manifest: true, state: 'OPEN' },
    ]);
    assert.deepEqual(await boardSummary(f.pool), FULL_OPEN_BOARD);

    const head = await readElectionHead(f.pool, ELECTION_ID);
    assert.equal(head?.state, 'OPEN');
    assert.equal(head?.manifest?.manifestHash, s.manifestHash);
    assert.deepEqual(head?.manifest?.signed, s.manifest);
    assert.deepEqual(head?.last?.signed, s.records[2]);
    assert.equal(head?.last?.recordHash, electionRecordHash(s.records[2]!.record));

    // Each state_change entry carries federal's signed record, checkable against the pinned key.
    const { rows } = await f.pool.query<{ body: { federal: unknown; to: string } }>(
      "SELECT body FROM board_entries WHERE entry_type = 'state_change' ORDER BY seq",
    );
    assert.equal(rows.length, 3);
    rows.forEach((row, i) => {
      assert.deepEqual(row.body.federal, s.records[i]);
      assert.ok(verifyElectionRecordSignature(row.body.federal, federalKey.publicKeyB64u).ok);
    });
    const { rows: st } = await f.pool.query<{ manifest: unknown }>(
      'SELECT manifest FROM election_state WHERE election_id = $1',
      [ELECTION_ID],
    );
    assert.deepEqual(st[0]?.manifest, s.manifest);
    assert.ok((await f.ctx.board.verifyChain(f.pool)).ok);
  });

  it('a county follows the same way', async () => {
    const f = await fresh('county');
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    assert.deepEqual(await boardSummary(f.pool), FULL_OPEN_BOARD);
    assert.equal(f.ctx.tier.id, 'pine');
  });

  it('incremental passes apply each step once; an unchanged summary is not even fetched', async () => {
    const f = await fresh();
    const s = sim();
    s.step();
    await catchUp(f, s);
    assert.equal(await stateOf(f), 'DRAFT');

    stub.calls.length = 0;
    const idle = await sync(f);
    assert.deepEqual(idle.applied, []);
    // Phase 5a: the year records come first in every pass.
    assert.deepEqual(
      stub.calls,
      ['/demo-year', '/elections'],
      'nothing new claimed: no detail call',
    );

    s.step();
    await catchUp(f, s);
    assert.equal(await stateOf(f), 'KEY_CEREMONY');
    assert.equal((await lifecycleCounts(f.pool)).manifests, 0);

    // The manifest is stored as soon as federal publishes it, before OPEN.
    s.finalize();
    serve(s.detail());
    const r = await sync(f);
    assert.deepEqual(r.applied, [
      { electionId: ELECTION_ID, records: 0, manifest: true, state: 'KEY_CEREMONY' },
    ]);
    assert.equal(
      (await readElectionHead(f.pool, ELECTION_ID))?.manifest?.manifestHash,
      s.manifestHash,
    );

    s.step();
    await catchUp(f, s);
    s.step();
    await catchUp(f, s);
    assert.equal(await stateOf(f), 'CLOSED');
    assert.deepEqual(await boardSummary(f.pool), [...FULL_OPEN_BOARD, ['state_change', 'CLOSED']]);
  });

  it('a follower that was down catches up in one transaction', async () => {
    const f = await fresh();
    const s = sim();
    s.step();
    await catchUp(f, s);
    s.advanceTo('CLOSED');
    serve(s.detail());
    const r = await sync(f);
    assert.deepEqual(r.applied, [
      { electionId: ELECTION_ID, records: 3, manifest: true, state: 'CLOSED' },
    ]);
    assert.deepEqual(await boardSummary(f.pool), [...FULL_OPEN_BOARD, ['state_change', 'CLOSED']]);
  });

  it('several elections are followed independently', async () => {
    const f = await fresh();
    const a = sim().advanceTo('OPEN');
    const b = new FederalSim(cfg, federalKey, 'second-election').advanceTo('DRAFT');
    serve(a.detail());
    serve(b.detail(), 'second-election');
    const r = await sync(f);
    assert.equal(r.applied.length, 2);
    assert.equal(await stateOf(f), 'OPEN');
    assert.equal((await readElectionHead(f.pool, 'second-election'))?.state, 'DRAFT');
  });

  it('ELECTION_SYNC_ENABLED=false: the loop never runs on its own, runOnce still works', async () => {
    const f = await fresh('state', { env: { ELECTION_SYNC_INTERVAL_MS: '100' } });
    assert.equal(f.ctx.env.electionSyncEnabled, false);
    const ext = createElectionFollowExtension(f.ctx);
    assert.equal(ext.name, 'election-follow');
    serve(sim().advanceTo('DRAFT').detail());
    ext.start?.();
    await delay(400);
    assert.deepEqual(stub.calls, []);
    assert.equal(await stateOf(f), undefined);
    await ext.runOnce?.();
    assert.equal(await stateOf(f), 'DRAFT');
    await ext.stop?.();
  });

  it('ELECTION_SYNC_ENABLED=true: the loop runs on its own', async () => {
    const f = await fresh('state', {
      env: { ELECTION_SYNC_ENABLED: 'true', ELECTION_SYNC_INTERVAL_MS: '100' },
    });
    const ext = createElectionFollowExtension(f.ctx);
    serve(sim().advanceTo('DRAFT').detail());
    ext.start?.();
    for (let i = 0; i < 50 && (await stateOf(f)) !== 'DRAFT'; i++) await delay(100);
    await ext.stop?.();
    assert.equal(await stateOf(f), 'DRAFT');
  });

  it('federal unreachable: reachable false, nothing written, no throw', async () => {
    const f = await fresh();
    serve(sim().advanceTo('OPEN').detail());
    stub.fail = 503;
    const r = await sync(f);
    assert.deepEqual(r, {
      demoYear: { reachable: false, applied: [], refused: [] },
      reachable: false,
      applied: [],
      refused: [],
    });
    assert.ok(f.logs.some((l) => l.level === 'warn' && /unreachable/.test(l.message)));
    assert.deepEqual(await lifecycleCounts(f.pool), {
      board: 0,
      records: 0,
      manifests: 0,
      states: 0,
    });

    // A closed port too.
    const closed = await startStubFederal();
    const port = closed.port;
    await closed.close();
    const g = await startFollowerOn(port);
    const r2 = await sync(g);
    assert.equal(r2.reachable, false);
    assert.equal((await lifecycleCounts(g.pool)).board, 0);
  });

  const startFollowerOn = async (port: number): Promise<Follower> => {
    await follower?.close();
    follower = await startFollower({ db: 'state', cfg, identities, federalPort: () => port });
    return follower;
  };

  it('a list that is not an ElectionList is refused (error log), nothing written', async () => {
    const f = await fresh();
    serve({ electionId: 'BAD ID', state: 'OPEN' });
    const r = await sync(f);
    assert.equal(r.reachable, false);
    assert.ok(errorLogs(f.logs).some((l) => /refused/.test(l.message)));
    assert.equal((await lifecycleCounts(f.pool)).board, 0);
  });

  it('no pinned federal key in config: refused before any call', async () => {
    const f = await fresh('state', { cfg: withPublicKeys(cfg, { federal: null }) });
    serve(sim().advanceTo('OPEN').detail());
    const r = await sync(f);
    assert.equal(r.reachable, false);
    assert.deepEqual(stub.calls, []);
    assert.ok(errorLogs(f.logs).some((l) => /no pinned federal key/.test(l.message)));
    assert.equal((await lifecycleCounts(f.pool)).board, 0);
  });

  it('the federal tier refuses createElectionFollowExtension', async () => {
    const f = await fresh();
    const env = parseServerEnv({ TIER_ID: 'federal', DATABASE_URL: 'postgres://x@127.0.0.1/x' });
    const ctx = createTierContext({
      tier: getTier(cfg, 'federal'),
      jurisdictions: cfg,
      identity: federalKey,
      pool: f.pool,
      board: createBoardStore(federalKey),
      env,
    });
    assert.throws(() => createElectionFollowExtension(ctx), /federal does not follow/);
  });

  // ---- refused records (A4 dishonest federal / A1 network) ----

  it('refuses a record signed by another tier key (bad_signature)', async () => {
    const f = await fresh();
    const s = sim();
    const forged = resign(s.nextRecord(), auroraKey);
    serve({ ...s.advanceTo('DRAFT').detail(), records: [forged] });
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'bad_signature', seq: 1 });
    assert.deepEqual(r.applied, []);
    assert.deepEqual(await lifecycleCounts(f.pool), {
      board: 0,
      records: 0,
      manifests: 0,
      states: 0,
    });
  });

  it('refuses a record tampered after signing (bad_signature)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    s.step(); // CLOSED
    const d = s.detail();
    const tampered = structuredClone(s.records[3]!);
    tampered.record.at = '2026-12-02T00:00:00.000Z';
    d.records[3] = tampered;
    serve(d);
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'bad_signature', seq: 4 });
    assert.equal(await stateOf(f), 'OPEN');
    assert.equal((await lifecycleCounts(f.pool)).board, 4);
  });

  it('refuses a validly signed regression OPEN -> DRAFT (bad_transition)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    const r3 = s.records[2]!.record;
    const regression = SignedElectionRecordSchema.parse(
      signElectionRecord(
        {
          version: 1,
          electionId: ELECTION_ID,
          seq: 4,
          from: 'OPEN',
          to: 'DRAFT',
          at: '2026-12-02T00:00:00.000Z',
          manifestHash: null,
          prevRecordHash: electionRecordHash(r3),
        },
        federalKey,
      ),
    );
    const d = s.detail();
    d.records.push(regression);
    serve(d);
    stub.forceState = 'DRAFT';
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'bad_transition', seq: 4 });
    assert.equal(await stateOf(f), 'OPEN');
    assert.deepEqual(await boardSummary(f.pool), FULL_OPEN_BOARD);
  });

  it('an exact replay of an applied record has no effect', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    const d = s.detail();
    d.records.push(structuredClone(s.records[1]));
    serve(d);
    stub.forceState = 'CLOSED';
    const r = await sync(f);
    assert.deepEqual(r.refused, []);
    assert.deepEqual(r.applied, []);
    assert.deepEqual(await boardSummary(f.pool), FULL_OPEN_BOARD);
  });

  it('refuses a replayed record within the new records (replay)', async () => {
    const f = await fresh();
    const s = sim();
    s.step();
    await catchUp(f, s);
    s.step(); // KEY_CEREMONY
    const d = s.detail();
    d.records.push(structuredClone(s.records[1]));
    serve(d);
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'replay', seq: 2 });
    assert.equal(await stateOf(f), 'KEY_CEREMONY');
    assert.deepEqual(await boardSummary(f.pool), [
      ['state_change', 'DRAFT'],
      ['state_change', 'KEY_CEREMONY'],
    ]);
  });

  it('refuses a gap (gap)', async () => {
    const f = await fresh();
    const s = sim();
    s.step();
    await catchUp(f, s);
    s.advanceTo('OPEN');
    const d = s.detail();
    d.records = [d.records[0], d.records[2]]; // record 2 withheld
    serve(d);
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'gap', seq: 3 });
    assert.equal(await stateOf(f), 'DRAFT');
    assert.deepEqual(await lifecycleCounts(f.pool), {
      board: 1,
      records: 1,
      manifests: 0,
      states: 1,
    });
  });

  it('refuses a validly signed record that does not chain to the applied one (broken_chain)', async () => {
    const f = await fresh();
    const s = sim();
    s.step();
    await catchUp(f, s);
    // A record 2 built on another record 1 (different `at`), signed with federal's real key.
    const other = resign(s.records[0]!.record, federalKey, { at: '2026-11-30T00:00:00.000Z' });
    const r2 = resign(s.nextRecord(), federalKey, {
      prevRecordHash: electionRecordHash(other.record),
    });
    serve({ ...s.detail(), records: [s.records[0], r2], state: 'KEY_CEREMONY' });
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'broken_chain', seq: 2 });
    assert.equal(await stateOf(f), 'DRAFT');
  });

  it('refuses a record for another election inside the detail (wrong_election)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('DRAFT');
    const other = new FederalSim(cfg, federalKey, 'other-election').advanceTo('DRAFT');
    serve({ ...s.detail(), records: other.records });
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'wrong_election', seq: 1 });
    assert.equal((await lifecycleCounts(f.pool)).board, 0);
  });

  it('refuses a detail for another election than asked (wrong_election)', async () => {
    const f = await fresh();
    const other = new FederalSim(cfg, federalKey, 'other-election').advanceTo('DRAFT');
    serve(other.detail(), ELECTION_ID);
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'wrong_election', seq: null });
    assert.equal((await lifecycleCounts(f.pool)).board, 0);
  });

  it('refuses a detail that does not parse (malformed), every pass while it persists', async () => {
    const f = await fresh();
    const d = sim().advanceTo('DRAFT').detail();
    (d.records[0] as { signature: string }).signature = 'not-a-signature';
    serve(d);
    for (let pass = 1; pass <= 2; pass++) {
      const r = await sync(f);
      assertRefused(r, f, { what: 'record', reason: 'malformed', seq: null });
      assert.equal(errorLogs(f.logs).length, pass);
    }
    assert.equal((await lifecycleCounts(f.pool)).board, 0);
  });

  it('applies a valid prefix and refuses the forged record after it', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    const d = s.detail();
    d.records[2] = resign(s.records[2]!.record, auroraKey);
    serve(d);
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'bad_signature', seq: 3 });
    assert.deepEqual(r.applied, [
      { electionId: ELECTION_ID, records: 2, manifest: true, state: 'KEY_CEREMONY' },
    ]);
    assert.deepEqual(await boardSummary(f.pool), [
      ['state_change', 'DRAFT'],
      ['state_change', 'KEY_CEREMONY'],
      ['manifest', null],
    ]);
  });

  // ---- refused manifests ----

  /** Federal at KEY_CEREMONY with `manifest` published; the follower already at KEY_CEREMONY. */
  const manifestCase = async (
    mutate: (s: FederalSim) => unknown,
  ): Promise<{ f: Follower; r: ElectionSyncReport }> => {
    const f = await fresh();
    const s = sim().advanceTo('KEY_CEREMONY');
    await catchUp(f, s);
    s.finalize();
    const d = s.detail();
    d.manifest = mutate(s);
    serve(d);
    const r = await sync(f);
    assert.equal(await stateOf(f), 'KEY_CEREMONY');
    assert.equal((await lifecycleCounts(f.pool)).manifests, 0, 'nothing stored');
    assert.equal((await lifecycleCounts(f.pool)).board, 2, 'no manifest entry');
    return { f, r };
  };
  const reSigned = (s: FederalSim, change: (m: ElectionManifest) => void): SignedManifest => {
    const m = structuredClone(s.manifest!.manifest);
    change(m);
    return signManifest(m, federalKey);
  };

  it('refuses a manifest signed by another key (bad_signature)', async () => {
    const { f, r } = await manifestCase((s) => signManifest(s.manifest!.manifest, auroraKey));
    assertRefused(r, f, { what: 'manifest', reason: 'bad_signature', seq: null });
  });

  it('refuses a manifest tampered after signing (bad_signature)', async () => {
    const { f, r } = await manifestCase((s) => {
      const m = structuredClone(s.manifest!);
      m.manifest.closesAt = '2026-12-09T00:00:00.000Z';
      return m;
    });
    assertRefused(r, f, { what: 'manifest', reason: 'bad_signature' });
  });

  it('refuses a manifest with different tierPublicKeys (tier_keys_mismatch)', async () => {
    const { f, r } = await manifestCase((s) =>
      reSigned(s, (m) => {
        // aurora's key replaced by federal's: a manifest naming keys the config does not pin.
        m.tierPublicKeys[1]!.publicKey = m.tierPublicKeys[0]!.publicKey;
      }),
    );
    assertRefused(r, f, { what: 'manifest', reason: 'tier_keys_mismatch' });
  });

  it('refuses a manifest with a different trustee set (trustees_mismatch)', async () => {
    const { f, r } = await manifestCase((s) => reSigned(s, (m) => void m.trustees.pop()));
    assertRefused(r, f, { what: 'manifest', reason: 'trustees_mismatch' });
  });

  it('S15: refuses a manifest whose trustee key has no valid proof of knowledge', async () => {
    const { f, r } = await manifestCase((s) =>
      reSigned(s, (m) => {
        // A rogue last key: a fresh point with the old proof (which proves nothing about it).
        const last = m.trustees.at(-1)!;
        last.publicKey = encodePoint(mulBase(randomScalar()));
      }),
    );
    assertRefused(r, f, { what: 'manifest', reason: 'invalid_trustee_key' });
  });

  it('refuses a manifest with a wrong joint key (joint_key_mismatch)', async () => {
    const { f, r } = await manifestCase((s) =>
      reSigned(s, (m) => {
        m.jointKey = m.trustees[0]!.publicKey;
      }),
    );
    assertRefused(r, f, { what: 'manifest', reason: 'joint_key_mismatch' });
  });

  // ---- the ballot template: some subset of the optional options, nothing else ----

  const VALE = { contestId: 'president', optionId: 'vale' };
  const presidentOf = (m: ElectionManifest): ManifestContest => {
    const c = m.contests.find((x) => x.contestId === 'president');
    if (c === undefined) throw new Error('fixture has no president contest');
    return c;
  };

  it('accepts and stores a manifest that includes an optional option', async () => {
    const f = await fresh('county');
    const s = sim();
    s.includeOptional = [VALE];
    s.advanceTo('OPEN');
    serve(s.detail());
    const r = await sync(f);
    assert.deepEqual(r.refused, []);
    assert.deepEqual(await boardSummary(f.pool), FULL_OPEN_BOARD);
    const head = await readElectionHead(f.pool, ELECTION_ID);
    assert.equal(head?.state, 'OPEN');
    assert.deepEqual(head?.manifest?.signed, s.manifest);
    assert.deepEqual(
      presidentOf(head!.manifest!.signed.manifest).options.map((o) => o.optionId),
      ['rivers', 'summit', 'meadow', 'skip', 'vale'],
    );
  });

  it('accepts and stores a manifest without the optional option', async () => {
    const f = await fresh('county');
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    const head = await readElectionHead(f.pool, ELECTION_ID);
    assert.deepEqual(
      presidentOf(head!.manifest!.signed.manifest).options.map((o) => o.optionId),
      ['rivers', 'summit', 'meadow', 'skip'],
    );
  });

  const contestCases: [string, (m: ElectionManifest) => void][] = [
    [
      'an option not in the template',
      (m) => void presidentOf(m).options.push({ optionId: 'mallory', label: 'Mallory' }),
    ],
    ['a missing required option', (m) => void presidentOf(m).options.splice(1, 1)],
    ['a relabelled option', (m) => void (presidentOf(m).options[0]!.label = 'Someone Else')],
    ['reordered options', (m) => void presidentOf(m).options.reverse()],
    [
      'a relabelled optional option',
      (m) => void presidentOf(m).options.push({ optionId: 'vale', label: 'Robin Vail' }),
    ],
    [
      'an optional option out of template order',
      (m) => void presidentOf(m).options.unshift({ optionId: 'vale', label: 'Robin Vale' }),
    ],
    ['a retitled contest', (m) => void (presidentOf(m).title = 'Supreme Leader')],
  ];
  for (const [what, change] of contestCases) {
    it(`refuses a manifest with ${what} (contests_mismatch), nothing stored`, async () => {
      const { f, r } = await manifestCase((s) => reSigned(s, change));
      assertRefused(r, f, { what: 'manifest', reason: 'contests_mismatch', seq: null });
    });
  }

  // ---- Phase 5a: version 2 manifests (the election's year, name and team names) ----

  const RENAMED = {
    year: 2026,
    title: 'Spring Race',
    optionLabels: [
      { contestId: 'president', optionId: 'rivers', label: 'Team Rocket' },
      { contestId: 'president', optionId: 'summit', label: 'Team Blue' },
    ],
  };

  it('applies a version 2 manifest with a free name and renamed teams', async () => {
    const f = await fresh('county');
    const s = sim();
    s.v2 = RENAMED;
    s.advanceTo('OPEN');
    serve(s.detail());
    const r = await sync(f);
    assert.deepEqual(r.refused, [], JSON.stringify(r.refused));
    assert.deepEqual(await boardSummary(f.pool), FULL_OPEN_BOARD);
    const m = (await readElectionHead(f.pool, ELECTION_ID))!.manifest!.signed.manifest;
    assert.equal(m.version, 2);
    assert.equal(m.title, 'Spring Race');
    assert.deepEqual(
      presidentOf(m).options.map((o) => o.label),
      ['Team Rocket', 'Team Blue', 'Casey Meadow', 'Skip this contest'],
    );
  });

  const v2Malformed: [string, (m: ElectionManifest) => void][] = [
    [
      'two labels equal ignoring case',
      (m) => void (presidentOf(m).options[1]!.label = 'team rocket'),
    ],
    ['a 41-character label', (m) => void (presidentOf(m).options[0]!.label = 'x'.repeat(41))],
    ['a bidi override in a label', (m) => void (presidentOf(m).options[0]!.label = 'A\u202EB')],
    ['a control character in the name', (m) => void (m.title = 'Spring\u0007Race')],
    ['no year', (m) => void delete (m as { year?: number }).year],
  ];
  for (const [what, change] of v2Malformed) {
    it(`refuses a version 2 manifest with ${what} (malformed), nothing stored`, async () => {
      const { f, r } = await manifestCase(() => {
        // A federal-signed version 2 manifest for the same election, changed and signed again.
        const v2 = sim();
        v2.v2 = RENAMED;
        v2.finalize();
        return reSigned(v2, change);
      });
      // The detail embeds the manifest schema: the whole answer is refused as malformed.
      assertRefused(r, f, { what: 'record', reason: 'malformed', seq: null });
    });
  }

  const v2Structure: [string, (m: ElectionManifest) => void][] = [
    ['reordered options', (m) => void presidentOf(m).options.reverse()],
    [
      'an added option',
      (m) => void presidentOf(m).options.push({ optionId: 'mallory', label: 'Mallory' }),
    ],
    ['a removed required option', (m) => void presidentOf(m).options.splice(2, 1)],
    ['a retitled contest', (m) => void (presidentOf(m).title = 'Supreme Leader')],
  ];
  for (const [what, change] of v2Structure) {
    it(`refuses a version 2 manifest with ${what} (contests_mismatch): labels are free, structure is not`, async () => {
      const { f, r } = await manifestCase(() => {
        // A federal-signed version 2 manifest for the same election, changed and signed again.
        const v2 = sim();
        v2.v2 = RENAMED;
        v2.finalize();
        return reSigned(v2, change);
      });
      assertRefused(r, f, { what: 'manifest', reason: 'contests_mismatch', seq: null });
    });
  }

  it('trustees are config.trustees: a four-trustee follower refuses the tiers and accepts its four', async () => {
    const FOUR = [
      { id: 'federal', name: 'Federal election office' },
      { id: 'team-a-observer', name: 'Team A observer' },
      { id: 'team-b-observer', name: 'Team B observer' },
      { id: 'auditor', name: 'Independent auditor' },
    ];
    const four = parseJurisdictionsConfig({ ...structuredClone(cfg), trustees: FOUR });

    // A federal-signed manifest whose trustees are the six fixture trustees (the tier ids).
    const f = await fresh('state', { cfg: four });
    const s = sim().advanceTo('KEY_CEREMONY');
    await catchUp(f, s);
    s.finalize();
    serve(s.detail());
    const r = await sync(f);
    assertRefused(r, f, { what: 'manifest', reason: 'trustees_mismatch' });
    assert.equal((await lifecycleCounts(f.pool)).manifests, 0);

    // Federal with the four: the manifest lists them in config order and is applied.
    stub.details.clear();
    const g = await fresh('county', { cfg: four });
    const s4 = new FederalSim(four, federalKey, 'four-trustees').advanceTo('OPEN');
    serve(s4.detail(), 'four-trustees');
    const r4 = await sync(g);
    assert.deepEqual(r4.refused, []);
    const head = await readElectionHead(g.pool, 'four-trustees');
    assert.equal(head?.state, 'OPEN');
    assert.deepEqual(
      head?.manifest?.signed.manifest.trustees.map((t) => t.trusteeId),
      listTrustees(four).map((t) => t.id),
    );
    assert.deepEqual(
      listTrustees(four).map((t) => t.id),
      ['federal', 'team-a-observer', 'team-b-observer', 'auditor'],
    );
  });

  it('an OPEN record under a refused manifest is refused (manifest_mismatch)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    const d = s.detail();
    d.manifest = signManifest(s.manifest!.manifest, auroraKey);
    serve(d);
    const r = await sync(f);
    assertRefused(r, f, { what: 'manifest', reason: 'bad_signature' });
    assertRefused(r, f, { what: 'record', reason: 'manifest_mismatch', seq: 3 });
    assert.equal(await stateOf(f), 'KEY_CEREMONY');
    assert.deepEqual(await lifecycleCounts(f.pool), {
      board: 2,
      records: 2,
      manifests: 0,
      states: 1,
    });
  });

  it('a follower still at DRAFT does not store the manifest yet', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    const d = s.detail();
    d.records[1] = resign(s.records[1]!.record, auroraKey);
    serve(d);
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'bad_signature', seq: 2 });
    assert.deepEqual(await boardSummary(f.pool), [['state_change', 'DRAFT']]);
  });

  // ---- equivocation ----

  it('refuses a different validly signed manifest once one is stored (manifest_conflict)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('KEY_CEREMONY');
    s.finalize();
    await catchUp(f, s);
    const before = await lifecycleCounts(f.pool);
    // Federal re-finalizes with another window, signs it, and opens under the new manifest.
    s.finalize({ closesAt: '2026-12-15T00:00:00.000Z' });
    s.step();
    serve(s.detail());
    const r = await sync(f);
    assertRefused(r, f, { what: 'conflict', reason: 'manifest_conflict', seq: null });
    assert.deepEqual(r.applied, []);
    assert.deepEqual(await lifecycleCounts(f.pool), before);
    assert.equal(await stateOf(f), 'KEY_CEREMONY');
  });

  it('refuses a different validly signed record at an applied seq (record_conflict)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('KEY_CEREMONY');
    await catchUp(f, s);
    // Federal rewrites history: another record 2, then continues from it.
    const fork = new FederalSim(cfg, federalKey);
    fork.records.push(s.records[0]!);
    fork.records.push(resign(s.records[1]!.record, federalKey, { at: '2026-12-01T05:00:00.000Z' }));
    fork.finalize();
    fork.step();
    serve(fork.detail());
    const r = await sync(f);
    assertRefused(r, f, { what: 'conflict', reason: 'record_conflict', seq: 2 });
    assert.deepEqual(r.applied, []);
    assert.equal(await stateOf(f), 'KEY_CEREMONY');
    assert.deepEqual(await lifecycleCounts(f.pool), {
      board: 2,
      records: 2,
      manifests: 0,
      states: 1,
    });
  });

  it('a tampered copy of an applied record is a forgery (bad_signature), not federal equivocation', async () => {
    const f = await fresh();
    const s = sim().advanceTo('KEY_CEREMONY');
    await catchUp(f, s);
    const d = s.detail();
    // Record 2 with `at` changed after signing; the original federal signature kept.
    d.records[1] = {
      ...s.records[1]!,
      record: { ...s.records[1]!.record, at: '2030-01-01T00:00:00.000Z' },
    };
    serve(d);
    stub.forceState = 'CLOSED'; // the summary claims news, so the follower fetches
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'bad_signature', seq: 2 });
    assert.ok(
      r.refused.every((x) => x.what !== 'conflict'),
      `no conflict is claimed: ${JSON.stringify(r.refused)}`,
    );
    assert.ok(
      errorLogs(f.logs).every((l) => l.message !== 'election sync: federal record conflict'),
      'federal is not blamed',
    );
    assert.equal(await stateOf(f), 'KEY_CEREMONY');
  });

  it('a record signed by another key at an applied seq is a forgery (bad_signature)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('KEY_CEREMONY');
    await catchUp(f, s);
    const d = s.detail();
    d.records[1] = resign(s.records[1]!.record, auroraKey, { at: '2026-12-01T05:00:00.000Z' });
    serve(d);
    stub.forceState = 'CLOSED'; // the summary claims news, so the follower fetches
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'bad_signature', seq: 2 });
    assert.ok(
      r.refused.every((x) => x.what !== 'conflict'),
      JSON.stringify(r.refused),
    );
  });

  it('a tampered copy of the stored manifest is a forgery (bad_signature), not manifest_conflict', async () => {
    const f = await fresh();
    const s = sim().advanceTo('KEY_CEREMONY');
    s.finalize();
    await catchUp(f, s);
    const before = await lifecycleCounts(f.pool);
    const d = s.detail();
    d.manifest = {
      ...s.manifest!,
      manifest: { ...s.manifest!.manifest, closesAt: '2030-01-01T00:00:00.000Z' },
    };
    serve(d);
    stub.forceState = 'CLOSED'; // the summary claims news, so the follower fetches
    const r = await sync(f);
    assertRefused(r, f, { what: 'manifest', reason: 'bad_signature', seq: null });
    assert.ok(
      r.refused.every((x) => x.what !== 'conflict'),
      JSON.stringify(r.refused),
    );
    assert.ok(
      errorLogs(f.logs).every((l) => l.message !== 'election sync: federal manifest conflict'),
      'federal is not blamed',
    );
    assert.deepEqual(await lifecycleCounts(f.pool), before);
  });

  // ---- federal's bounded list ----

  it("an election followed here keeps propagating after it drops out of federal's list", async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    // Federal closes it, but 100 newer elections pushed it out of GET /elections.
    s.step();
    serve(s.detail());
    stub.unlisted.add(ELECTION_ID);
    stub.calls.length = 0;
    const r = await sync(f);
    assert.deepEqual(r.refused, []);
    assert.deepEqual(r.applied, [
      { electionId: ELECTION_ID, records: 1, manifest: false, state: 'CLOSED' },
    ]);
    assert.ok(stub.calls.includes(`/elections/${ELECTION_ID}`), JSON.stringify(stub.calls));
    assert.equal(await stateOf(f), 'CLOSED');
  });

  it('an unlisted election is still verified like any other (a forged close is refused)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    const d = s.detail();
    d.records.push(resign(s.nextRecord(), auroraKey));
    serve(d);
    stub.unlisted.add(ELECTION_ID);
    const r = await sync(f);
    assertRefused(r, f, { what: 'record', reason: 'bad_signature', seq: 4 });
    assert.equal(await stateOf(f), 'OPEN');
  });

  it('an election unknown here and missing from the list is never fetched', async () => {
    const f = await fresh();
    serve(sim().advanceTo('OPEN').detail());
    stub.unlisted.add(ELECTION_ID);
    const r = await sync(f);
    assert.deepEqual(r.applied, []);
    assert.ok(!stub.calls.includes(`/elections/${ELECTION_ID}`), JSON.stringify(stub.calls));
  });

  // ---- election_state is only a cache of the signed chain ----

  it('an election_state that disagrees with the last applied record stops the pass loudly', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    await f.pool.query("UPDATE election_state SET state = 'KEY_CEREMONY' WHERE election_id = $1", [
      ELECTION_ID,
    ]);
    s.step();
    serve(s.detail());
    await assert.rejects(
      sync(f),
      /election_state says KEY_CEREMONY but its last record \(3\) moves to OPEN/,
    );
    assert.ok(
      errorLogs(f.logs).some((l) => l.message === 'election sync: apply failed'),
      'logged at error',
    );
    const { rows } = await f.pool.query('SELECT count(*)::int AS n FROM election_records');
    assert.equal(rows[0].n, 3, 'nothing applied');
  });

  it('onRecordApplied runs once per applied record, inside the apply transaction (Phase 4b)', async () => {
    const f = await fresh('county');
    const s = sim().advanceTo('OPEN');
    serve(s.detail());
    const seen: [string, number, number][] = [];
    const r = await runElectionSync({
      ctx: f.ctx,
      peers: f.ctx.peers,
      onRecordApplied: async (client, signed) => {
        // Inside the transaction: the record just applied is visible on this client only.
        const { rows } = await client.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM election_records WHERE election_id = $1',
          [signed.record.electionId],
        );
        const outside = await f.pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM election_records WHERE election_id = $1',
          [signed.record.electionId],
        );
        seen.push([signed.record.to, rows[0]!.n, outside.rows[0]!.n]);
      },
    });
    assert.deepEqual(r.refused, []);
    assert.deepEqual(seen, [
      ['DRAFT', 1, 0],
      ['KEY_CEREMONY', 2, 0],
      ['OPEN', 3, 0],
    ]);
    // Nothing new: the hook does not run again.
    seen.length = 0;
    await runElectionSync({
      ctx: f.ctx,
      peers: f.ctx.peers,
      onRecordApplied: async (_c, signed) => {
        seen.push([signed.record.to, 0, 0]);
      },
    });
    assert.deepEqual(seen, []);
  });

  it('a throwing onRecordApplied rolls the whole apply back; the next pass applies it', async () => {
    const f = await fresh('county');
    const s = sim().advanceTo('OPEN');
    serve(s.detail());
    await assert.rejects(
      runElectionSync({
        ctx: f.ctx,
        peers: f.ctx.peers,
        onRecordApplied: async (_client, signed) => {
          if (signed.record.to === 'OPEN') throw new Error('hook failed');
        },
      }),
      /hook failed/,
    );
    assert.deepEqual(await lifecycleCounts(f.pool), {
      board: 0,
      records: 0,
      manifests: 0,
      states: 0,
    });
    assert.ok(errorLogs(f.logs).some((l) => l.message === 'election sync: apply failed'));
    const again = await runElectionSync({
      ctx: f.ctx,
      peers: f.ctx.peers,
      onRecordApplied: async () => undefined,
    });
    assert.equal(again.applied[0]?.state, 'OPEN');
    assert.equal(await stateOf(f), 'OPEN');
  });

  it('createElectionFollowExtension passes onRecordApplied to its loop', async () => {
    const f = await fresh('county');
    serve(sim().advanceTo('DRAFT').detail());
    const seen: string[] = [];
    const ext = createElectionFollowExtension(f.ctx, {
      onRecordApplied: async (_c, signed) => {
        seen.push(signed.record.to);
      },
    });
    await ext.runOnce?.();
    await ext.stop?.();
    assert.deepEqual(seen, ['DRAFT']);
  });

  it('a config without every tier key cannot verify a manifest (config_incomplete)', async () => {
    const f = await fresh('state', { cfg: withPublicKeys(cfg, { harbor: null }) });
    serve(sim().advanceTo('OPEN').detail());
    const r = await sync(f);
    assertRefused(r, f, { what: 'config', reason: 'config_incomplete' });
    assert.equal((await lifecycleCounts(f.pool)).board, 0);
  });

  it('records written by the loop are the exact federal bytes (signature verifies after a DB round trip)', async () => {
    const f = await fresh();
    const s = sim().advanceTo('OPEN');
    await catchUp(f, s);
    const { rows } = await f.pool.query<{ record: unknown; signature: Buffer }>(
      'SELECT record, signature FROM election_records ORDER BY seq',
    );
    rows.forEach((row, i) => {
      const signed = { record: row.record, signature: s.records[i]!.signature };
      assert.ok(verifyElectionRecordSignature(signed, federalKey.publicKeyB64u).ok);
      assert.equal(Buffer.from(row.signature).length, 64);
    });
  });
});
