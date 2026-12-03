// Simulate voting and Close voting end to end (Phase 4b spec 7 step 5; DESIGN 20): the real
// @vs/simulator in-process against the six fixture tiers of @vs/e2e/harness with their own
// background loops (election follow, registration sync and the roster push), over real HTTP with
// the website's Origin. Setup, Randomize, Simulate registration (3 per county), then Simulate
// voting: every selected voter signs in, gets an alias, makes a voting passkey and casts one
// ballot to its county, state and federal through @vs/voting-client (the website's logic), and
// every county's ballot count agrees at all three tiers with identical sealed totals and no
// reconciler alert. A second press casts nothing; Close voting closes the election everywhere and
// every alias link is gone. The old site's /sim/status (v3) parses throughout, and no voting-key
// secret, tracking code or voting-key id reaches the simulator log or stdout/stderr. Only ever
// runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startCluster, type E2eCluster } from '@vs/e2e/harness';
import { createBoardStore, createPool, Reconciler } from '@vs/server-core';
import {
  listCountyIds,
  listTiers,
  ReconcileSnapshotSchema,
  SIM_PATHS,
  SIM_VOTE,
  SimJobViewSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  TierCountsSchema,
  TierElectionStatusSchema,
  type SimCloseResult,
  type SimJobView,
  type SimRandomizeResult,
  type SimRegisterResult,
  type SimStatus,
  type SimVoteResult,
} from '@vs/shared';
import { demoDb, superuserUrlFor, underHarness } from '@vs/test-harness/env';
import type { RetrySchedule } from '@vs/voting-client';
import {
  createSimulator,
  SimVotesFileSchema,
  type Simulator,
  type SimVotesFile,
} from '../src/index.js';
import { tempRoot, WEB_ORIGIN, waitFor, type TempRoot } from './helpers.js';

let c: E2eCluster;
let sim: Simulator;
let base: string;
let dirs: TempRoot;
let electionId = '';
let firstVote: SimVoteResult;
const logs: string[] = [];
// Every /sim/status (v3) document read while the jobs ran: the deployed old site must parse all.
const v3Seen: string[] = [];

// Everything written to stdout/stderr while this file runs (passed through unchanged).
const captured: string[] = [];
const realStdout = process.stdout.write.bind(process.stdout);
const realStderr = process.stderr.write.bind(process.stderr);
function startCapture(): void {
  const wrap =
    (real: typeof process.stdout.write): typeof process.stdout.write =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      captured.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString(),
      );
      return (real as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
    };
  process.stdout.write = wrap(realStdout);
  process.stderr.write = wrap(realStderr);
}
function stopCapture(): void {
  process.stdout.write = realStdout;
  process.stderr.write = realStderr;
}

const TEST_RETRY: RetrySchedule = {
  delaysMs: [200, 400, 800],
  maxAttempts: 6,
  maxRetryAfterMs: 2_000,
  timeoutMs: 15_000,
};

async function simStatus(): Promise<SimStatus> {
  return SimStatusSchema.parse(await (await fetch(`${base}${SIM_PATHS.statusV4}`)).json());
}

async function readV3(): Promise<void> {
  const text = await (await fetch(`${base}${SIM_PATHS.status}`)).text();
  SimStatusV3Schema.parse(JSON.parse(text));
  v3Seen.push(text);
}

/** Starts a job, reads the v3 status while it runs, and waits for it to succeed. */
async function runJob(path: string, body: unknown): Promise<SimJobView> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json();
  assert.equal(res.status, 202, JSON.stringify(json));
  const started = SimJobViewSchema.parse(json);
  const done = (): boolean =>
    sim.status().job?.jobId === started.jobId && sim.status().job?.state !== 'running';
  while (!done()) {
    await readV3();
    await new Promise((r) => setTimeout(r, 100));
  }
  await readV3();
  const job = (await simStatus()).job;
  assert.ok(job);
  assert.equal(job.jobId, started.jobId);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  return job;
}

async function countsAt(tierId: string, countyId: string) {
  const res = await c.request(tierId, 'GET', `/counts?election=${electionId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const county = TierCountsSchema.parse(res.body).counties.find((x) => x.countyId === countyId);
  assert.ok(county, `${tierId} lists ${countyId}`);
  return county;
}

function countyTiers(countyId: string): string[] {
  const county = listTiers(c.cfg).find((t) => t.id === countyId);
  assert.ok(county?.stateId);
  return [countyId, county.stateId, c.cfg.federal.id];
}

async function votesFiles(): Promise<SimVotesFile[]> {
  const dir = join(dirs.dataDir, 'votes', electionId);
  const out: SimVotesFile[] = [];
  for (const name of (await readdir(dir)).sort()) {
    out.push(SimVotesFileSchema.parse(JSON.parse(await readFile(join(dir, name), 'utf8'))));
  }
  return out;
}

describe(
  'Simulate voting and Close voting end to end on the fixture cluster',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        startCapture();
        c = await startCluster({ backgroundSync: true, syncIntervalMs: 200 });
        dirs = await tempRoot();
        sim = await createSimulator({
          cfg: c.cfg,
          configPath: c.configPath,
          dataDir: dirs.dataDir,
          trusteesDir: dirs.trusteesDir,
          instanceId: 'simulator-voting-e2e',
          bootstrap: {
            admin: async () => (await c.bootstrapAdmin()).code,
            registrar: async (countyId) => (await c.bootstrapRegistrar(countyId)).code,
          },
          tierBaseUrl: (id) => c.baseUrl(id),
          log: (level, message, data) =>
            logs.push(`${level} ${message} ${JSON.stringify(data ?? {})}`),
          pollIntervalMs: 100,
          registeredTimeoutMs: 60_000,
          followTimeoutMs: 60_000,
          requestTimeoutMs: 10_000,
          voteRetry: TEST_RETRY,
          keyReadyTimeoutMs: 30_000,
        });
        base = await sim.listen(0);
      },
      { timeout: 180_000 },
    );
    after(async () => {
      stopCapture();
      await sim?.close();
      await c?.close();
      await dirs?.remove();
    });

    it(
      'setup, Randomize and Simulate registration (3 per county)',
      { timeout: 300_000 },
      async () => {
        const setup = SimJobViewSchema.parse(await sim.setup());
        assert.equal(setup.state, 'succeeded', JSON.stringify(setup.error));
        const randomize = (await runJob(SIM_PATHS.randomize, {})).result as SimRandomizeResult;
        electionId = randomize.electionId;
        const register = (await runJob(SIM_PATHS.register, { perCounty: 3 }))
          .result as SimRegisterResult;
        assert.deepEqual(
          register.counties.map((x) => [x.countyId, x.enrolled, x.failed]),
          listCountyIds(c.cfg).map((id) => [id, 3, 0]),
        );
        assert.equal((await simStatus()).voting, null, 'nobody has voted yet');
      },
    );

    it(
      'Simulate voting: every selected voter casts to all three tiers; the tiers agree',
      { timeout: 300_000 },
      async () => {
        firstVote = (await runJob(SIM_PATHS.vote, {})).result as SimVoteResult;
        assert.equal(firstVote.kind, 'vote');
        assert.equal(firstVote.electionId, electionId);
        assert.equal(firstVote.skipped, 0);
        assert.deepEqual(
          firstVote.counties.map((x) => x.countyId),
          listCountyIds(c.cfg),
        );
        let total = 0;
        for (const county of firstVote.counties) {
          assert.equal(county.enrolled, 3);
          assert.ok(county.turnoutPct >= SIM_VOTE.turnoutMinPct, String(county.turnoutPct));
          assert.ok(county.turnoutPct <= SIM_VOTE.turnoutMaxPct, String(county.turnoutPct));
          assert.equal(county.target, Math.round((3 * county.turnoutPct) / 100));
          assert.equal(county.failed, 0, county.countyId);
          assert.equal(county.voted, county.target, county.countyId);
          total += county.voted;
          // The county, its state and federal all hold exactly these ballots, with identical
          // sealed totals.
          const snapshots = [];
          for (const tierId of countyTiers(county.countyId)) {
            const counts = await countsAt(tierId, county.countyId);
            assert.equal(counts.ballotCount, county.voted, `${tierId} ${county.countyId}`);
            assert.equal(counts.submissionCount, county.voted, `${tierId} ${county.countyId}`);
            const res = await c.request(
              tierId,
              'GET',
              `/reconcile?election=${electionId}&county=${county.countyId}`,
            );
            assert.equal(res.status, 200, JSON.stringify(res.body));
            snapshots.push(ReconcileSnapshotSchema.parse(res.body));
          }
          for (const s of snapshots) {
            assert.equal(s.totalsHash, snapshots[0]?.totalsHash, county.countyId);
            assert.equal(s.activeSetHash, snapshots[0]?.activeSetHash, county.countyId);
          }
        }
        assert.equal(firstVote.castThisRun, total);
        assert.ok(total >= 2 * firstVote.counties.length);

        // The ground truth in sim-data: counts only, one voted entry per ballot.
        const files = await votesFiles();
        assert.equal(files.length, firstVote.counties.length);
        for (const f of files) {
          assert.ok(f.voters.every((v) => v.state === 'voted' && v.tc !== null && v.votingKey));
          for (const options of Object.values(f.tally)) {
            const sum = Object.values(options).reduce((s, n) => s + n, 0);
            assert.equal(sum, f.voters.length);
          }
        }
        const status = await simStatus();
        assert.deepEqual(
          status.voting?.counties.map((x) => [x.countyId, x.voted]),
          firstVote.counties.map((x) => [x.countyId, x.voted]),
        );

        // The reconciler at every tier, no grace period: nothing to record.
        for (const t of listTiers(c.cfg)) {
          const pool = createPool(superuserUrlFor(demoDb(t.id).database), 1);
          try {
            const reconciler = new Reconciler({
              tierId: t.id,
              jurisdictions: c.cfg,
              pool,
              board: createBoardStore(await c.identity(t.id)),
              peerBaseUrl: (id) => c.baseUrl(id),
              graceMs: 0,
              unreachableMs: 0,
            });
            for (let run = 0; run < 2; run++) {
              const report = await reconciler.runOnce();
              assert.deepEqual(report.errors, [], t.id);
              assert.deepEqual(report.alertsCreated, [], t.id);
            }
          } finally {
            await pool.end();
          }
          const alerts = await c.sql(t.id, 'SELECT 1 FROM alerts');
          assert.equal(alerts.length, 0, t.id);
        }
      },
    );

    it(
      'a second Simulate voting casts nothing (every selected voter already voted)',
      { timeout: 300_000 },
      async () => {
        const again = (await runJob(SIM_PATHS.vote, {})).result as SimVoteResult;
        assert.equal(again.castThisRun, 0);
        assert.equal(
          again.skipped,
          firstVote.counties.reduce((s, x) => s + x.voted, 0),
        );
        for (const county of again.counties) {
          const counts = await countsAt(county.countyId, county.countyId);
          assert.equal(counts.submissionCount, county.voted, county.countyId);
        }
      },
    );

    it(
      'Close voting closes the election at every tier; every alias link is deleted',
      { timeout: 300_000 },
      async () => {
        const links = new Map<string, number>();
        for (const countyId of listCountyIds(c.cfg)) {
          const rows = await c.sql<{ n: string }>(
            countyId,
            'SELECT count(*) AS n FROM alias_links WHERE election_id = $1',
            [electionId],
          );
          links.set(countyId, Number(rows[0]?.n));
          assert.ok((links.get(countyId) ?? 0) >= 2, countyId);
        }
        const closed = (await runJob(SIM_PATHS.close, {})).result as SimCloseResult;
        assert.equal(closed.kind, 'close');
        assert.equal(closed.electionId, electionId);
        const followers = listTiers(c.cfg).filter((t) => t.kind !== 'federal').length;
        assert.deepEqual(closed.followers, { closed: followers, total: followers });
        for (const t of listTiers(c.cfg)) {
          const res = await c.request(t.id, 'GET', `/election-status/${electionId}`);
          assert.equal(TierElectionStatusSchema.parse(res.body).state, 'CLOSED', t.id);
        }
        for (const countyId of listCountyIds(c.cfg)) {
          assert.deepEqual(await c.sql(countyId, 'SELECT 1 FROM alias_links'), [], countyId);
          const deleted = await c.sql<{ body: { deleted: number } }>(
            countyId,
            "SELECT body FROM board_entries WHERE entry_type = 'alias_links_deleted'",
          );
          assert.deepEqual(
            deleted.map((d) => d.body.deleted),
            [links.get(countyId)],
            countyId,
          );
        }
        // Nothing is left to close.
        const res = await fetch(`${base}${SIM_PATHS.close}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
          body: '{}',
        });
        assert.equal(res.status, 202);
        await waitFor(() => sim.status().job?.state !== 'running', 60_000, 50);
        assert.equal(sim.status().job?.error?.code, 'no_open_election');
      },
    );

    it('the old site status (v3) parsed throughout and shows vote and close jobs as none', () => {
      assert.ok(v3Seen.length >= 4, String(v3Seen.length));
      for (const text of v3Seen) {
        const v3 = SimStatusV3Schema.parse(JSON.parse(text));
        if (v3.job !== null) assert.ok(['setup', 'randomize', 'register'].includes(v3.job.kind));
      }
    });

    it('no voting-key secret, voting-key id or tracking code in the log or on stdout/stderr', async () => {
      const forbidden: string[] = [];
      for (const f of await votesFiles()) {
        for (const v of f.voters) {
          if (v.votingKey !== null) forbidden.push(v.votingKey.secretKey, v.votingKey.credentialId);
          if (v.tc !== null) forbidden.push(v.tc);
        }
      }
      assert.ok(forbidden.length >= 3 * 2 * listCountyIds(c.cfg).length);
      const logText = logs.join('\n');
      assert.ok(
        logs.some((l) => l.includes('vote')),
        'the vote job logged something',
      );
      const outText = captured.join('');
      for (const value of forbidden) {
        assert.equal(logText.includes(value), false, 'a voting secret is in the simulator log');
        assert.equal(outText.includes(value), false, 'a voting secret is on stdout/stderr');
      }
    });
  },
);
