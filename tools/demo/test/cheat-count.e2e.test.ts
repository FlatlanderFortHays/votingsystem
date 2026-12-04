// Phase 5b end to end (spec 11.3, 12; DESIGN 11, 12, 20; THREAT_MODEL S01-S03, S14, S16, S23):
// Simulate cheating and the Count job with the demo's real insider callback (demoCheats: each
// tier's OWNER database role and its signing key) against the six fixture tiers of
// @vs/e2e/harness, with their own background loops and the reconciler on (300 ms interval, 1 s
// grace), and the real @vs/simulator in-process over HTTP with the website's Origin.
//   Election A: pine stuffs 5 ballots (aurora and federal find 5 missing, pine 5 extra against each;
//   pine's roster grows by 5), cedar tosses 2 (aurora and federal find 2 extra), and harbor is both
//   stuffed and edited at borealis (all three differ). The Count job with a lying trustee: federal
//   refuses the false share, the basis names pine and cedar as the odd tiers and withholds harbor
//   (no_majority), certified; the agreeing tiers' numbers equal the simulator's own tally (so the
//   tossed ballots are counted from aurora and federal) and the odd county says disputed.
//   Election B: aurora edits 2 of pine's ballots (aurora's own sweep: stored_ballot_invalid; every
//   tier: totals_mismatch); the count names aurora odd for pine and the result is honest.
// The frozen /sim/status v5, v4 and v3 parse throughout (the count and cheat jobs show as no job);
// v6 shows the cheats and the count summary. No title, team name or database URL in any log.
// Only ever runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { verifyResultEntry } from '@vs/crypto/election';
import { startCluster, type E2eCluster } from '@vs/e2e/harness';
import {
  AlertListSchema,
  getTier,
  listTiers,
  ReconcileSummarySchema,
  SIM_PATHS,
  SimJobViewV6Schema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
  SimStatusV6Schema,
  TierElectionStatusSchema,
  TierResultsSchema,
  type AlertRecord,
  type ResultBody,
  type SimCheatResult,
  type SimCountResult,
  type SimCreateElectionRequest,
  type SimJobViewV6,
  type SimStatusV6,
} from '@vs/shared';
import { createSimulator, SimVotesFileSchema, type Simulator } from '@vs/simulator';
import { underHarness } from '@vs/test-harness/env';
import { demoCheats } from '../src/cheat.js';

const WEB_ORIGIN = 'http://localhost:5173';
const FORM: SimCreateElectionRequest = {
  title: 'Lantern Bay Cheating Drill',
  options: [
    { optionId: 'rivers', label: 'Team Ember Owl', percent: 50 },
    { optionId: 'summit', label: 'Team Quartz Heron', percent: 40 },
    { optionId: 'meadow', label: 'Casey Meadow', percent: 5 },
    { optionId: 'skip', label: 'Skip this contest', percent: 5 },
  ],
};
const UNTRUSTED_TEXT = [FORM.title, 'Team Ember Owl', 'Team Quartz Heron'];
const STUFFED_TEAM = 'summit';

let c: E2eCluster;
let sim: Simulator;
let base = '';
let root = '';
const simLogs: string[] = [];
const tierLogs: string[] = [];
let electionA = '';
let electionB = '';
// Every v3/v4/v5 document read while the jobs ran: the deployed old site must parse them all.
let statusReads = 0;

async function post(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

/** v3, v4, v5 (frozen) and v6 all parse; a count or cheat job is no job in v5 (and so v4, v3). */
async function statuses(): Promise<SimStatusV6> {
  const texts = await Promise.all(
    [SIM_PATHS.status, SIM_PATHS.statusV4, SIM_PATHS.statusV5, SIM_PATHS.statusV6].map(
      async (p) => {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 200, p);
        return res.text();
      },
    ),
  );
  const v3 = SimStatusV3Schema.parse(JSON.parse(texts[0]!));
  const v4 = SimStatusSchema.parse(JSON.parse(texts[1]!));
  const v5 = SimStatusV5Schema.parse(JSON.parse(texts[2]!));
  const v6 = SimStatusV6Schema.parse(JSON.parse(texts[3]!));
  if (v6.job !== null && (v6.job.kind === 'count' || v6.job.kind === 'cheat')) {
    assert.equal(v5.job, null, 'v5 shows a count or cheat job as no job');
    assert.equal(v4.job, null, 'v4 too');
    assert.equal(v3.job, null, 'v3 too');
  }
  for (const text of texts.slice(0, 3)) {
    assert.equal(text.includes('"cheats"'), false, 'no 5b field in a frozen document');
  }
  statusReads += 1;
  return v6;
}

/** Starts a job and waits for it, reading every status version while it runs. */
async function runJob(path: string, body: unknown, timeoutMs = 240_000): Promise<SimJobViewV6> {
  const started = await post(path, body);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  // Each route answers its own (frozen v4, v5, or v6) job view; every one carries these two.
  const view = started.body as { jobId: string; kind: string };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = sim.statusV6().job;
    if (job?.jobId === view.jobId && job.state !== 'running') break;
    assert.ok(Date.now() < deadline, `job ${view.kind} timed out`);
    await statuses();
    await new Promise((r) => setTimeout(r, 150));
  }
  const job = (await statuses()).job;
  assert.ok(job);
  assert.equal(job.jobId, view.jobId);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  return job;
}

async function waitFor(what: string, check: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function alerts(
  tierId: string,
  electionId: string,
  countyId: string,
): Promise<AlertRecord[]> {
  const res = await c.request(
    tierId,
    'GET',
    `/alerts?election=${electionId}&county=${countyId}&limit=500`,
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return AlertListSchema.parse(res.body).alerts;
}

/** Distinct tracking codes of `kind` alerts the observer recorded against `peer`. */
async function ballotAlerts(
  observer: string,
  electionId: string,
  countyId: string,
  kind: 'missing_ballot' | 'extra_ballot',
  peer: string,
): Promise<number> {
  const tcs = new Set<string>();
  for (const a of await alerts(observer, electionId, countyId)) {
    const b = a.body;
    if (b.kind === kind && b.peer === peer && b.observer === observer) tcs.add(b.tc);
  }
  return tcs.size;
}

async function hasAlert(
  observer: string,
  electionId: string,
  countyId: string,
  kind: string,
  peer: string | null,
): Promise<boolean> {
  return (await alerts(observer, electionId, countyId)).some(
    (a) => a.body.kind === kind && (peer === null || ('peer' in a.body && a.body.peer === peer)),
  );
}

async function rosterAliases(
  tierId: string,
  electionId: string,
  countyId: string,
): Promise<number> {
  const res = await c.request(tierId, 'GET', `/reconcile/summary?election=${electionId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const entry = ReconcileSummarySchema.parse(res.body).counties.find(
    (x) => x.snapshot.countyId === countyId,
  );
  assert.ok(entry);
  return entry.rosterAliases;
}

/** Every tier's verified result for `countyId` (federal, its state, the county). */
async function countyResults(
  electionId: string,
  basisHash: string,
  countyId: string,
): Promise<Map<string, ResultBody>> {
  const county = listTiers(c.cfg).find((t) => t.id === countyId);
  assert.ok(county?.stateId);
  const out = new Map<string, ResultBody>();
  for (const tierId of [countyId, county.stateId, c.cfg.federal.id]) {
    const res = await c.request(tierId, 'GET', `/results?election=${electionId}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const answer = TierResultsSchema.parse(res.body);
    const key = getTier(c.cfg, tierId).publicKey;
    assert.ok(key);
    const tier = listTiers(c.cfg).find((t) => t.id === tierId);
    assert.ok(tier);
    for (const entry of answer.results) {
      const check = verifyResultEntry(entry, {
        tierId,
        tierPublicKey: key,
        electionId,
        basisHash,
        countyIds: tier.scope,
      });
      assert.ok(check.ok, `${tierId}: ${JSON.stringify(check)}`);
      if (check.body.countyId === countyId) out.set(tierId, check.body);
    }
  }
  return out;
}

/** The simulator's own tally of the county (its votes file; ground truth). */
async function simulatedTally(
  electionId: string,
  countyId: string,
): Promise<{ tally: Record<string, Record<string, number>>; untallied: number }> {
  const file = SimVotesFileSchema.parse(
    JSON.parse(
      await readFile(join(root, 'sim-data', 'votes', electionId, `${countyId}.json`), 'utf8'),
    ),
  );
  return { tally: file.tally, untallied: file.untallied };
}

/** A counted result equals the simulator's own tally, contest by contest and option by option. */
async function assertHonest(electionId: string, body: ResultBody, label: string): Promise<void> {
  assert.equal(body.status, 'counted', label);
  assert.ok(body.contests, label);
  const truth = await simulatedTally(electionId, body.countyId);
  assert.equal(truth.untallied, 0, `${label}: every simulated choice is known`);
  for (const contest of body.contests) {
    for (const o of contest.options) {
      assert.equal(
        o.count,
        truth.tally[contest.contestId]?.[o.optionId] ?? 0,
        `${label} ${contest.contestId}/${o.optionId}`,
      );
    }
  }
}

async function cheat(
  electionId: string,
  method: 'stuff' | 'toss' | 'edit',
  countyId: string,
  count: number,
): Promise<SimCheatResult> {
  const job = await runJob(SIM_PATHS.cheat, {
    electionId,
    method,
    countyId,
    optionId: method === 'toss' ? null : STUFFED_TEAM,
    count,
  });
  assert.ok(job.result?.kind === 'cheat');
  return job.result;
}

async function followersAt(electionId: string, state: string): Promise<boolean> {
  for (const t of listTiers(c.cfg)) {
    const res = await c.request(t.id, 'GET', `/election-status/${electionId}`);
    if (res.status !== 200 || TierElectionStatusSchema.parse(res.body).state !== state)
      return false;
  }
  return true;
}

describe(
  'Phase 5b: Simulate cheating and Count with the demo insider on the fixture cluster',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        c = await startCluster({
          backgroundSync: true,
          syncIntervalMs: 200,
          env: {
            RECONCILE_ENABLED: 'true',
            RECONCILE_INTERVAL_MS: '300',
            RECONCILE_GRACE_MS: '1000',
            LOG_LEVEL: 'info',
          },
          logSink: (text) => tierLogs.push(text),
        });
        root = await mkdtemp(join(tmpdir(), 'vs-cheat-count-'));
        sim = await createSimulator({
          cfg: c.cfg,
          configPath: c.configPath,
          dataDir: join(root, 'sim-data'),
          trusteesDir: join(root, 'trustees'),
          instanceId: 'demo-cheat-count-e2e',
          bootstrap: {
            admin: async () => (await c.bootstrapAdmin()).code,
            registrar: async (countyId) => (await c.bootstrapRegistrar(countyId)).code,
          },
          tierBaseUrl: (id) => c.baseUrl(id),
          log: (level, message, data) =>
            simLogs.push(`${level} ${message} ${JSON.stringify(data ?? {})}`),
          pollIntervalMs: 100,
          registeredTimeoutMs: 60_000,
          followTimeoutMs: 60_000,
          requestTimeoutMs: 10_000,
          keyReadyTimeoutMs: 30_000,
          // The demo's insider, exactly as npm run demo builds it (the harness's databases).
          cheat: demoCheats(c.cfg, c.databaseUrls(), { keysDir: c.keysDir, webOrigin: WEB_ORIGIN }),
        });
        base = await sim.listen(0);
      },
      { timeout: 180_000 },
    );
    after(async () => {
      await sim?.close();
      await c?.close();
      if (root !== '')
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    it(
      'setup, New election A, Simulate registration (4 per county) and voting',
      { timeout: 400_000 },
      async () => {
        const setup = await sim.setup();
        assert.equal(setup.state, 'succeeded', JSON.stringify(setup.error));
        const status = await statuses();
        assert.equal(status.cheat.available, true, 'the demo insider is configured');
        const created = await runJob(SIM_PATHS.elections, FORM);
        assert.ok(created.result?.kind === 'create');
        electionA = created.result.electionId;
        assert.match(electionA, /^sim-/);
        await runJob(SIM_PATHS.register, { perCounty: 4 });
        const voted = await runJob(SIM_PATHS.vote, { electionId: electionA });
        assert.ok(voted.result?.kind === 'vote');
        for (const county of voted.result.counties) {
          assert.ok(county.voted >= 2, `${county.countyId} has ballots to cheat with`);
        }
      },
    );

    it(
      "stuffing at pine: flagged by aurora and federal, and pine's roster grows",
      { timeout: 120_000 },
      async () => {
        const rosterBefore = await rosterAliases('pine', electionA, 'pine');
        const result = await cheat(electionA, 'stuff', 'pine', 5);
        assert.deepEqual(
          [result.method, result.tierId, result.countyId, result.requested, result.affected],
          ['stuff', 'pine', 'pine', 5, 5],
        );
        assert.equal(await rosterAliases('pine', electionA, 'pine'), rosterBefore + 5);
        await waitFor('the stuffing alerts', async () => {
          const counts = await Promise.all([
            ballotAlerts('aurora', electionA, 'pine', 'missing_ballot', 'pine'),
            ballotAlerts('federal', electionA, 'pine', 'missing_ballot', 'pine'),
            ballotAlerts('pine', electionA, 'pine', 'extra_ballot', 'aurora'),
            ballotAlerts('pine', electionA, 'pine', 'extra_ballot', 'federal'),
          ]);
          return counts.every((n) => n === 5);
        });
      },
    );

    it(
      'tossing at cedar; stuffing harbor and editing it at borealis',
      { timeout: 180_000 },
      async () => {
        const tossed = await cheat(electionA, 'toss', 'cedar', 2);
        assert.deepEqual([tossed.tierId, tossed.affected], ['cedar', 2]);
        await waitFor('the tossing alerts', async () => {
          const counts = await Promise.all([
            ballotAlerts('aurora', electionA, 'cedar', 'extra_ballot', 'cedar'),
            ballotAlerts('federal', electionA, 'cedar', 'extra_ballot', 'cedar'),
          ]);
          return counts.every((n) => n === 2);
        });
        const stuffed = await cheat(electionA, 'stuff', 'harbor', 3);
        assert.equal(stuffed.affected, 3);
        const edited = await cheat(electionA, 'edit', 'harbor', 2);
        assert.deepEqual(
          [edited.tierId, edited.countyId, edited.affected],
          ['borealis', 'harbor', 2],
        );
        await waitFor('borealis finds its edited ballots', () =>
          hasAlert('borealis', electionA, 'harbor', 'stored_ballot_invalid', null),
        );
        const v6 = await statuses();
        const entry = v6.elections.find((e) => e.electionId === electionA);
        assert.deepEqual(
          entry?.cheats.map((x) => [x.method, x.tierId, x.countyId, x.requested, x.affected]),
          [
            ['stuff', 'pine', 'pine', 5, 5],
            ['toss', 'cedar', 'cedar', 2, 2],
            ['stuff', 'harbor', 'harbor', 3, 3],
            ['edit', 'borealis', 'harbor', 2, 2],
          ],
        );
      },
    );

    it(
      'Close voting, then Count with a lying trustee: refused, two of three, withheld, certified',
      { timeout: 300_000 },
      async () => {
        await runJob(SIM_PATHS.close, { electionId: electionA });
        const job = await runJob(SIM_PATHS.count, {
          electionId: electionA,
          lyingTrustee: 'aurora',
        });
        assert.ok(job.result?.kind === 'count');
        const result: SimCountResult = job.result;
        assert.deepEqual(
          result.counties.map((x) => [x.countyId, x.outcome, x.oddTier, x.reason]),
          [
            ['pine', 'two_of_three', 'pine', null],
            ['cedar', 'two_of_three', 'cedar', null],
            ['harbor', 'withheld', null, 'no_majority'],
          ],
        );
        assert.deepEqual(
          result.refusals.map((r) => r.trusteeId),
          ['aurora'],
        );
        assert.equal(result.certified, true);
        assert.equal(result.results.published, result.results.total);
        assert.equal(result.comparison.people, 0, JSON.stringify(result.comparison));
        assert.equal(
          result.comparison.counted,
          result.comparison.simulated + result.comparison.untallied,
        );
        await waitFor('CERTIFIED at every tier', () => followersAt(electionA, 'CERTIFIED'));

        // Pine (stuffed) and cedar (tossed) are counted from their state and federal: honest.
        for (const countyId of ['pine', 'cedar']) {
          const byTier = await countyResults(electionA, result.basisHash, countyId);
          assert.equal(byTier.get(countyId)?.status, 'disputed', `${countyId} is the odd one`);
          assert.equal(byTier.get(countyId)?.contests, null);
          for (const tierId of ['aurora', 'federal']) {
            const body = byTier.get(tierId);
            assert.ok(body, `${tierId} published ${countyId}`);
            await assertHonest(electionA, body, `${tierId}/${countyId}`);
          }
        }
        const harbor = await countyResults(electionA, result.basisHash, 'harbor');
        for (const tierId of ['harbor', 'borealis', 'federal']) {
          assert.deepEqual(
            [harbor.get(tierId)?.status, harbor.get(tierId)?.reason],
            ['withheld', 'no_majority'],
            tierId,
          );
        }
        // The lie never reached a decryption_shares row.
        const lies = await c.sql(
          'federal',
          "SELECT 1 FROM election_admin_actions WHERE election_id = $1 AND action = 'shares_refused'",
          [electionA],
        );
        assert.equal(lies.length, 1);
        const v6 = await statuses();
        const entry = v6.elections.find((e) => e.electionId === electionA);
        assert.ok(entry?.count);
        assert.equal(entry.count.certified, true);
        assert.equal(entry.count.basisHash, result.basisHash);
        // A cheat after the count is refused before the database is touched.
        const late = await post(SIM_PATHS.cheat, {
          electionId: electionA,
          method: 'toss',
          countyId: 'pine',
          optionId: null,
          count: 1,
        });
        if (late.status === 202) {
          const view = SimJobViewV6Schema.parse(late.body);
          await waitFor('the late cheat', async () => sim.statusV6().job?.state !== 'running');
          const ended = (await statuses()).job;
          assert.equal(ended?.jobId, view.jobId);
          assert.equal(ended?.state, 'failed');
          assert.equal(ended?.error?.code, 'cheat_too_late');
        } else {
          assert.equal(late.status, 409, JSON.stringify(late.body));
        }
      },
    );

    it(
      "election B: a state edits pine's ballots; aurora is the odd one and the result is honest",
      { timeout: 400_000 },
      async () => {
        const created = await runJob(SIM_PATHS.elections, FORM);
        assert.ok(created.result?.kind === 'create');
        electionB = created.result.electionId;
        await runJob(SIM_PATHS.vote, { electionId: electionB });
        const edited = await cheat(electionB, 'edit', 'pine', 2);
        assert.deepEqual([edited.tierId, edited.countyId, edited.affected], ['aurora', 'pine', 2]);
        await waitFor('the state edit alerts', async () => {
          const invalid = (await alerts('aurora', electionB, 'pine')).filter(
            (a) => a.body.kind === 'stored_ballot_invalid',
          ).length;
          const checks = await Promise.all([
            hasAlert('pine', electionB, 'pine', 'totals_mismatch', 'aurora'),
            hasAlert('federal', electionB, 'pine', 'totals_mismatch', 'aurora'),
            hasAlert('aurora', electionB, 'pine', 'totals_mismatch', null),
          ]);
          return invalid >= 2 && checks.every(Boolean);
        });
        await runJob(SIM_PATHS.close, { electionId: electionB });
        const job = await runJob(SIM_PATHS.count, { electionId: electionB });
        assert.ok(job.result?.kind === 'count');
        const result = job.result;
        assert.deepEqual(
          result.counties.map((x) => [x.countyId, x.outcome, x.oddTier]),
          [
            ['pine', 'two_of_three', 'aurora'],
            ['cedar', 'agreed', null],
            ['harbor', 'agreed', null],
          ],
        );
        assert.deepEqual(result.refusals, []);
        assert.equal(result.certified, true);
        assert.equal(result.comparison.people, 0, JSON.stringify(result.comparison));
        const pine = await countyResults(electionB, result.basisHash, 'pine');
        assert.equal(pine.get('aurora')?.status, 'disputed');
        assert.equal(pine.get('aurora')?.reason, 'totals_differ');
        for (const tierId of ['pine', 'federal']) {
          const body = pine.get(tierId);
          assert.ok(body);
          await assertHonest(electionB, body, `${tierId}/pine`);
        }
        const cedar = await countyResults(electionB, result.basisHash, 'cedar');
        for (const tierId of ['cedar', 'aurora', 'federal']) {
          const body = cedar.get(tierId);
          assert.ok(body);
          await assertHonest(electionB, body, `${tierId}/cedar`);
        }
      },
    );

    it('the frozen status documents parsed throughout; no title, team name or URL in any log', () => {
      assert.ok(statusReads > 10, `read ${statusReads} times`);
      assert.ok(simLogs.some((l) => l.includes('cheat done')));
      assert.ok(simLogs.some((l) => l.includes('false share refused')));
      assert.ok(simLogs.some((l) => l.includes('election certified')));
      const text = [...simLogs, ...tierLogs].join('\n');
      for (const word of UNTRUSTED_TEXT) {
        assert.equal(text.includes(word), false, `a log line contains ${word}`);
      }
      for (const url of Object.values(c.databaseUrls())) {
        assert.equal(text.includes(url), false, 'a database URL in a log line');
      }
      assert.equal(/postgres(ql)?:\/\//.test(text), false, 'a database URL in a log line');
    });
  },
);
