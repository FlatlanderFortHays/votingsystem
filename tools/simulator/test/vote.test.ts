// Simulate voting (DESIGN 20; Phase 4b spec 6.2, 6.5) against a stub world (vote-world.ts) and an
// injected runVote stub standing in for @vs/voting-client's flow (whose own tests cover it; the
// integrator's voting e2e runs the real one against real tiers). It checks: the target election
// (the newest OPEN one whose federal records verify; none -> no_open_election); turnout drawn once
// per county and kept; the top-up after new enrolments; an idempotent re-run; the already-voted
// path; failures counted and voting_failed; manifest_refused stopping the job; bounded
// concurrency; the voting key saved BEFORE the cast, in an authenticator separate from the login
// one; choices drawn from the county's popularity and kept only as tally counts; ballot
// randomness never from sim.random; the v3 and v4 status during and after the job; no alias,
// credential id, tracking code, choice or token in any log line; and the automatic simulated
// registrar running on during a vote job.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { randomBytes } from '@vs/crypto';
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  SimJobViewSchema,
  SimStatusV5Schema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimVoteResultSchema,
  type SimJobView,
  type SimVoteResult,
} from '@vs/shared';
import {
  envRng,
  ManifestRefusedError,
  TierCallError,
  TIER_ROLES,
  type BallotContext,
  type CheckLine,
  type TierLine,
  type TierRole,
  type VoteDriver,
  type VoteRunResult,
  type VotingClientEnv,
} from '@vs/voting-client';
import { SimStore, type RunVoteFn, type SimVotesFile } from '../src/index.js';
import { failureCode } from '../src/vote.js';
import { simRequest, startTestSim, waitFor, WEB_ORIGIN, type TestSim } from './helpers.js';
import { creationOptions, NOW, voteWorld, type VoteWorld } from './vote-world.js';

const E_OLD = 'sim-20261202-090000';
const E_NEW = 'sim-20261202-095000';
const TIERS: Record<string, Record<TierRole, string>> = {
  pine: { county: 'pine', state: 'aurora', federal: 'federal' },
  cedar: { county: 'cedar', state: 'aurora', federal: 'federal' },
  harbor: { county: 'harbor', state: 'borealis', federal: 'federal' },
};

/** The ballot contests the stub's context shows per county (the manifest's labels). */
function fakeContext(countyId: string, electionId: string): BallotContext {
  const contests = [
    {
      contestId: 'president',
      title: 'President',
      options: [
        { optionId: 'rivers', label: 'Alex Rivers' },
        { optionId: 'summit', label: 'Blair Summit' },
        { optionId: 'meadow', label: 'Casey Meadow' },
        { optionId: 'skip', label: 'Skip this contest' },
      ],
    },
  ];
  return { countyId, electionId, contests } as unknown as BallotContext;
}

const tcOf = (n: number): string => bytesToB64u(new Uint8Array(32).fill(n));
const aliasOf = (n: number): string => `${'Q'.repeat(21)}${'AQgw'[n % 4]}`;

function lines(
  countyId: string,
  state: (role: TierRole) => TierLine['state'],
  code = 'x',
): Record<TierRole, TierLine> {
  const out = {} as Record<TierRole, TierLine>;
  for (const role of TIER_ROLES) {
    const s = state(role);
    out[role] = {
      role,
      tierId: TIERS[countyId]![role],
      state: s,
      attempt: 1,
      nextRetryAt: null,
      boardSeq: s === 'confirmed' ? 7 : null,
      signed: null,
      problem: s === 'confirmed' ? null : { code, message: code },
    };
  }
  return out;
}

function checks(countyId: string, state: CheckLine['state']): Record<TierRole, CheckLine> {
  const out = {} as Record<TierRole, CheckLine>;
  for (const role of TIER_ROLES) {
    out[role] = {
      role,
      tierId: TIERS[countyId]![role],
      state,
      seq: 1,
      boardSeq: 3,
      problem: null,
    };
  }
  return out;
}

type Behaviour = (
  d: VoteDriver,
  voter: { countyId: string; loginId: string; n: number },
) => 'cast' | VoteRunResult | Error | Promise<'cast' | VoteRunResult | Error>;

interface StubRun {
  runVote: RunVoteFn;
  calls: { countyId: string; loginId: string; created: boolean; choices: Record<string, string> }[];
  envs: VotingClientEnv[];
  /** Every alias, tc, voting-key id and token the stub handed out or saw (for the log scan). */
  secrets: Set<string>;
  /** Active voting key per login credential id (the stub's roster). */
  roster: Map<string, string>;
  maxInFlight(): number;
  /** Assertions the stub made inside the flow (thrown errors show up as test failures). */
  problems: string[];
}

/**
 * A runVote that does what the real one does with the driver, in the same order: heldKey ->
 * (create -> onKeyCreated) -> choose -> sign; then answers per `behaviour`.
 */
function stubRunVote(
  world: VoteWorld,
  dataDir: string,
  behaviour: Behaviour = () => 'cast',
  delayMs = 0,
): StubRun {
  const calls: StubRun['calls'] = [];
  const envs: VotingClientEnv[] = [];
  const secrets = new Set<string>();
  const roster = new Map<string, string>();
  const problems: string[] = [];
  let inFlight = 0;
  let max = 0;
  let n = 0;
  const runVote: RunVoteFn = async (env, d) => {
    envs.push(env);
    inFlight += 1;
    max = Math.max(max, inFlight);
    try {
      const who = world.voterTokens.get(d.token);
      if (who === undefined || who.countyId !== d.countyId) throw new Error('not a voter session');
      secrets.add(d.token);
      const i = ++n;
      const voter = { countyId: d.countyId, loginId: who.credentialId, n: i };
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));

      const active = roster.has(who.credentialId) ? [roster.get(who.credentialId)!] : [];
      let keyId = d.heldKey(active);
      const created = keyId === null;
      if (keyId === null) {
        const response = await d.create(creationOptions('Vote key · test') as never);
        keyId = response.id;
        secrets.add(keyId);
        if (keyId === who.credentialId) problems.push('the voting key is the login passkey');
        roster.set(who.credentialId, keyId);
        await d.onKeyCreated?.(keyId);
        // Saved BEFORE the cast, with its secret.
        const file = await new SimStore(dataDir).readVotes(d.electionId, d.countyId);
        const saved = file?.voters.find((v) => v.votingKey?.credentialId === keyId);
        if (saved === undefined || saved.state !== 'key_created') {
          problems.push('the new voting key was not saved before the cast');
        }
      }
      // The login passkey cannot sign a cast: the voting key's authenticator is separate.
      await d
        .sign({
          challenge: new Uint8Array(32).fill(1),
          rpId: d.rpId,
          allowCredentialIds: [who.credentialId],
        })
        .then(
          () => problems.push('the login passkey signed a cast'),
          () => undefined,
        );
      const choices = d.choose(fakeContext(d.countyId, d.electionId));
      const challenge = new Uint8Array(32).fill(i % 256);
      const assertion = await d.sign({ challenge, rpId: d.rpId, allowCredentialIds: [keyId] });
      const client = JSON.parse(Buffer.from(assertion.clientDataJSON, 'base64url').toString()) as {
        challenge: string;
        origin: string;
        type: string;
      };
      if (
        assertion.credentialId !== keyId ||
        client.challenge !== bytesToB64u(challenge) ||
        client.origin !== WEB_ORIGIN ||
        client.type !== 'webauthn.get'
      ) {
        problems.push('the cast assertion is not over the challenge with the voting key');
      }
      calls.push({ countyId: d.countyId, loginId: who.credentialId, created, choices });

      const outcome = await behaviour(d, voter);
      if (outcome instanceof Error) throw outcome;
      if (outcome !== 'cast') return outcome;
      const tc = tcOf(i);
      secrets.add(tc);
      secrets.add(aliasOf(i));
      return {
        kind: 'cast',
        seq: 1,
        tc,
        trackingCode: 'TRACK',
        choices,
        outcome: {
          lines: lines(d.countyId, () => 'confirmed'),
          allConfirmed: true,
          reports: [],
        },
      };
    } finally {
      inFlight -= 1;
    }
  };
  return { runVote, calls, envs, secrets, roster, maxInFlight: () => max, problems };
}

interface Rig {
  t: TestSim;
  world: VoteWorld;
  stub: StubRun;
  store: SimStore;
  close(): Promise<void>;
}

async function rig(
  input: {
    enrolled: Record<string, number>;
    elections?: readonly string[];
    open?: readonly string[];
    shares?: Record<string, Record<string, Record<string, number>>>;
    behaviour?: Behaviour;
    delayMs?: number;
    concurrency?: number;
    random?: () => number;
    autoApprove?: boolean;
    year?: number; // the election files' year
    voterYear?: Record<string, number>;
  },
  world = voteWorld(),
): Promise<Rig> {
  const elections = input.elections ?? [E_OLD, E_NEW];
  for (const id of input.open ?? elections) world.addElection(id, 'OPEN');
  const { tempRoot } = await import('./helpers.js');
  const dirs = await tempRoot();
  await world.seed(dirs.dataDir, {
    elections,
    enrolled: input.enrolled,
    ...(input.year !== undefined ? { year: input.year } : {}),
    ...(input.voterYear !== undefined ? { voterYear: input.voterYear } : {}),
    shares: input.shares ?? {
      president: {
        pine: { rivers: 100, summit: 0, meadow: 0, skip: 0 },
        cedar: { rivers: 0, summit: 100, meadow: 0, skip: 0 },
        harbor: { rivers: 0, summit: 0, meadow: 100, skip: 0 },
      },
    },
  });
  const stub = stubRunVote(world, dirs.dataDir, input.behaviour, input.delayMs);
  const t = await startTestSim(
    {
      cfg: world.cfg,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      now: () => NOW,
      random: input.random ?? (() => 0.5),
      runVote: stub.runVote,
      voteConcurrency: input.concurrency ?? 4,
      bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
      ...(input.autoApprove === true
        ? { autoApprove: { activeIntervalMs: 20, idleIntervalMs: 20, nudgeMinGapMs: 0 } }
        : {}),
    },
    dirs,
  );
  return {
    t,
    world,
    stub,
    store: new SimStore(dirs.dataDir),
    async close() {
      await t.sim.close();
      await dirs.remove();
    },
  };
}

async function simulateVoting(t: TestSim, body: Record<string, unknown> = {}): Promise<SimJobView> {
  const res = await simRequest(t, { method: 'POST', path: '/sim/vote', body });
  assert.equal(res.statusCode, 202, res.body);
  const started = SimJobViewSchema.parse(res.json());
  assert.equal(started.kind, 'vote');
  await t.sim.idle();
  const job = t.sim.status().job;
  assert.ok(job);
  assert.equal(job.jobId, started.jobId);
  return SimJobViewSchema.parse(job);
}

function result(job: SimJobView): SimVoteResult {
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  return SimVoteResultSchema.parse(job.result);
}

async function votes(r: Rig, electionId: string, countyId: string): Promise<SimVotesFile> {
  const file = await r.store.readVotes(electionId, countyId);
  assert.ok(file, `${countyId} votes file`);
  return file;
}

function assertNoSecretsInLogs(r: Rig): void {
  const text = r.t.logs.join('\n');
  for (const s of r.stub.secrets) assert.equal(text.includes(s), false, 'a secret is in the log');
  for (const voters of [...r.world.principals.keys()]) {
    assert.equal(text.includes(voters), false, 'a credential id is in the log');
  }
  for (const option of ['rivers', 'summit', 'meadow', 'Alex Rivers', 'Blair Summit']) {
    assert.equal(text.includes(option), false, `a choice (${option}) is in the log`);
  }
}

describe('Simulate voting: election and selection', () => {
  it('votes in the newest OPEN election whose records verify, turnout drawn once and kept', async () => {
    // E_NEW is newest but closed; E_NEWEST is unknown to federal; E_BAD's records do not verify.
    const world = voteWorld();
    world.addElection(E_NEW, 'CLOSED');
    world.addElection('sim-20261202-095500', 'OPEN');
    world.corrupt('sim-20261202-095500');
    const r = await rig(
      {
        enrolled: { pine: 10, cedar: 4, harbor: 0 },
        elections: [E_OLD, E_NEW, 'sim-20261202-095500', 'sim-20261202-095900'],
        open: [E_OLD],
      },
      world,
    );
    try {
      const job = await simulateVoting(r.t);
      const res = result(job);
      assert.equal(res.electionId, E_OLD);
      // random() = 0.5: turnout U(55, 85) = 70%; targets round(10 * .7) = 7, round(4 * .7) = 3.
      assert.deepEqual(
        res.counties.map((c) => [
          c.countyId,
          c.enrolled,
          c.turnoutPct,
          c.target,
          c.voted,
          c.failed,
        ]),
        [
          ['pine', 10, 70, 7, 7, 0],
          ['cedar', 4, 70, 3, 3, 0],
          ['harbor', 0, 70, 0, 0, 0],
        ],
      );
      assert.equal(res.castThisRun, 10);
      assert.equal(res.skipped, 0);
      assert.equal(r.stub.calls.length, 10);
      assert.deepEqual(r.stub.problems, []);
      assert.ok(r.t.logs.some((l) => l.includes("federal's election records do not verify")));
      // Every voter created its own voting key, saved with its secret; the files say voted.
      const pine = await votes(r, E_OLD, 'pine');
      assert.equal(pine.voters.length, 7);
      for (const v of pine.voters) {
        assert.equal(v.state, 'voted');
        assert.ok(v.votingKey?.secretKey);
        assert.equal(v.seq, 1);
        assert.ok(v.tc);
      }
      assert.equal(new Set(pine.voters.map((v) => v.votingKey?.credentialId)).size, 7);
      // The choice follows the county's popularity and is kept as counts only.
      assert.deepEqual(pine.tally, { president: { rivers: 7 } });
      assert.deepEqual((await votes(r, E_OLD, 'cedar')).tally, { president: { summit: 3 } });
      assert.ok(r.stub.calls.every((c) => c.created));
      const text = await readFile(r.store.votesPath(E_OLD, 'pine'), 'utf8');
      assert.equal(/"choice|"choices|Alex Rivers/.test(text), false);
      assert.deepEqual(await r.store.readVotes(E_NEW, 'pine'), null);
      assertNoSecretsInLogs(r);
    } finally {
      await r.close();
    }
  });

  it('no OPEN simulator election: no_open_election, nothing cast', async () => {
    const world = voteWorld();
    world.addElection(E_OLD, 'CLOSED');
    world.addElection(E_NEW, 'KEY_CEREMONY');
    const r = await rig({ enrolled: { pine: 3 }, open: [] }, world);
    try {
      const job = await simulateVoting(r.t);
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.code, 'no_open_election');
      assert.equal(r.stub.calls.length, 0);
    } finally {
      await r.close();
    }
    // No election files at all.
    const empty = await rig({ enrolled: { pine: 3 }, elections: [] });
    try {
      assert.equal((await simulateVoting(empty.t)).error?.code, 'no_open_election');
    } finally {
      await empty.close();
    }
  });

  it('a re-run casts nothing new; after more enrolments it tops up with the same turnout', async () => {
    let draws = 0;
    const r = await rig({
      enrolled: { pine: 10, cedar: 4 },
      random: () => {
        draws += 1;
        return 0.5;
      },
    });
    try {
      const first = result(await simulateVoting(r.t));
      assert.equal(first.electionId, E_NEW);
      assert.equal(first.castThisRun, 10);
      // Draws: 3 turnouts, 10 selections, 10 choices (one contest). The ballot randomness is
      // never sim.random: the env hands no rng to the voting client, which uses randomBytes.
      assert.equal(draws, 3 + 10 + 10);
      for (const env of r.stub.envs) {
        assert.equal(env.rng, undefined);
        assert.equal(envRng(env), randomBytes);
        assert.deepEqual(env.headers, { origin: WEB_ORIGIN });
        assert.equal(env.tierUrl('pine'), 'http://stub.invalid/pine');
        assert.equal(env.cfg, r.world.cfg);
      }

      const again = result(await simulateVoting(r.t));
      assert.equal(again.castThisRun, 0);
      assert.equal(again.skipped, 10, 'every selected voter had already voted');
      assert.equal(r.stub.calls.length, 10, 'nobody votes twice');
      assert.equal(draws, 23, 'turnout is not drawn again');
      assert.deepEqual(
        again.counties.map((c) => [c.countyId, c.target, c.voted]),
        [
          ['pine', 7, 7],
          ['cedar', 3, 3],
          ['harbor', 0, 0],
        ],
      );

      // Four more pine voters enrol: 14 * 70% = 9.8 -> 10, so three more vote.
      const pineVoters = (await r.store.readVoters('pine'))?.voters ?? [];
      for (let k = 10; k < 14; k++) pineVoters.push(r.world.enrolledVoter('pine', k));
      await r.store.writeVoters('pine', pineVoters);
      await r.store.flush();
      const topUp = result(await simulateVoting(r.t));
      assert.equal(topUp.castThisRun, 3);
      assert.equal(topUp.counties[0]?.target, 10);
      assert.equal(topUp.counties[0]?.voted, 10);
      assert.equal(topUp.counties[0]?.turnoutPct, 70);
      assert.equal((await votes(r, E_NEW, 'pine')).tally.president?.rivers, 10);
      assert.equal(r.stub.calls.length, 13);
      // The v4 status shows the counts; the v3 one shows no vote job.
      const v4 = SimStatusSchema.parse((await simRequest(r.t, { path: '/sim/status/v4' })).json());
      assert.equal(v4.job?.kind, 'vote');
      const v3 = SimStatusV3Schema.parse((await simRequest(r.t, { path: '/sim/status' })).json());
      assert.equal(v3.job, null);
      assertNoSecretsInLogs(r);
    } finally {
      await r.close();
    }
  });
});

describe('Simulate voting: an election id and the election year (Phase 5a)', () => {
  it('votes in the election the request names, even when a newer one is open', async () => {
    const r = await rig({ enrolled: { pine: 4 } });
    try {
      const job = await simulateVoting(r.t, { electionId: E_OLD });
      assert.equal(result(job).electionId, E_OLD);
      // The v5 job view names the election; the frozen v4 view does not.
      const v5 = SimStatusV5Schema.parse(r.t.sim.statusV5());
      assert.equal(v5.job?.kind, 'vote');
      assert.equal(v5.job?.electionId, E_OLD);
      assert.ok(v5.elections.find((e) => e.electionId === E_OLD)?.voting);
      assert.equal(await r.store.readVotes(E_NEW, 'pine'), null);
      // {} still means the newest OPEN one (the deployed site sends {}).
      assert.equal(result(await simulateVoting(r.t)).electionId, E_NEW);
      // Both elections keep their voting progress in the v5 status.
      const after = SimStatusV5Schema.parse(r.t.sim.statusV5());
      assert.ok(after.elections.every((e) => e.voting !== null));
    } finally {
      await r.close();
    }
  });

  it('an election id the simulator did not make: 400 unknown_election, no job', async () => {
    const r = await rig({ enrolled: { pine: 2 } });
    try {
      for (const path of ['/sim/vote', '/sim/close']) {
        const res = await simRequest(r.t, {
          method: 'POST',
          path,
          body: { electionId: 'sim-20990101-000000' },
        });
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(res.json().error, 'unknown_election');
        const bad = await simRequest(r.t, { method: 'POST', path, body: { electionId: 'NO' } });
        assert.equal(bad.statusCode, 400);
        assert.equal(bad.json().error, 'bad_request');
      }
      assert.equal(r.t.sim.status().job, null);
      assert.equal(r.stub.calls.length, 0);
    } finally {
      await r.close();
    }
  });

  it('a named election that is not OPEN: no_open_election, nothing cast', async () => {
    const world = voteWorld();
    world.addElection(E_OLD, 'CLOSED');
    const r = await rig({ enrolled: { pine: 3 }, open: [E_NEW] }, world);
    try {
      const job = await simulateVoting(r.t, { electionId: E_OLD });
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.code, 'no_open_election');
      assert.equal(r.stub.calls.length, 0);
    } finally {
      await r.close();
    }
  });

  it("only voters registered for the election's year (the signed manifest's) are eligible", async () => {
    // A 2027 election (version 2 manifest): pine's voters renewed for 2027, cedar's only hold 2026.
    const world = voteWorld();
    world.addElection(E_NEW, 'OPEN', { year: 2027 });
    const r = await rig(
      {
        enrolled: { pine: 10, cedar: 4 },
        elections: [E_NEW],
        open: [],
        year: 2027,
        voterYear: { pine: 2027, cedar: 2026 },
      },
      world,
    );
    try {
      const res = result(await simulateVoting(r.t));
      assert.equal(res.electionId, E_NEW);
      assert.deepEqual(
        res.counties.map((c) => [c.countyId, c.enrolled, c.target, c.voted]),
        [
          ['pine', 10, 7, 7],
          ['cedar', 0, 0, 0],
          ['harbor', 0, 0, 0],
        ],
      );
      assert.ok(r.stub.calls.every((c) => c.countyId === 'pine'));
    } finally {
      await r.close();
    }
  });
});

describe('Simulate voting: outcomes', () => {
  it('already voted at all three counts as voted (skipped); anything else is a failure', async () => {
    const r = await rig({
      enrolled: { pine: 4 },
      concurrency: 1,
      behaviour: (d, v) => {
        if (v.n === 1) {
          return {
            kind: 'already_voted',
            last: { seq: 2, tc: tcOf(201) },
            check: checks('pine', 'active'),
          };
        }
        if (v.n === 2) {
          return {
            kind: 'already_voted',
            last: { seq: 1, tc: tcOf(202) },
            check: checks('pine', 'superseded'),
          };
        }
        if (v.n === 3) {
          return {
            kind: 'cast',
            seq: 1,
            tc: tcOf(203),
            trackingCode: 'T',
            choices: { president: 'rivers' },
            outcome: {
              lines: lines(
                'pine',
                (role) => (role === 'federal' ? 'gave_up' : 'confirmed'),
                'Service Unavailable!',
              ),
              allConfirmed: false,
              reports: [],
            },
          };
        }
        if (v.n === 4) return 'cast';
        return new TierCallError('pine', 'http', 403, 'credential_not_active');
      },
    });
    try {
      // random 0.5: 70% of 4 = 2.8 -> 3 selected.
      const res = result(await simulateVoting(r.t));
      assert.equal(res.castThisRun, 0);
      assert.equal(res.skipped, 1);
      assert.deepEqual(
        res.counties.map((c) => [c.countyId, c.target, c.voted, c.failed]).slice(0, 1),
        [['pine', 3, 1, 2]],
      );
      const pine = await votes(r, E_NEW, 'pine');
      const byState = pine.voters.map((v) => [v.state, v.failure, v.seq]).sort();
      // Voter 3's ballot reached the county and the state but not federal: the two-of-three count
      // counts it, so it is 'partial_cast' and in untallied, never "a person on the site" (F3).
      assert.deepEqual(byState, [
        ['failed', 'already_voted_superseded', null],
        ['failed', 'partial_cast', null],
        ['voted', null, 2],
      ]);
      assert.deepEqual(
        pine.tally,
        {},
        'a ballot that is not confirmed at all three is not counted',
      );
      // The voter found already voted at all three: its choice is unknown here, so it is counted
      // as untallied; so is the partial cast (ground truth: sum(tally) + untallied = voted +
      // partial_cast).
      assert.equal(pine.untallied, 2);
      assert.ok(r.t.logs.some((l) => l.includes('simulated ballot reached only some databases')));
      assert.ok(r.t.logs.some((l) => l.includes('simulated voter could not vote')));

      // A re-run retries only the two failed voters, with the voting keys they already hold.
      const before = r.stub.calls.length;
      const again = result(await simulateVoting(r.t));
      const retried = r.stub.calls.slice(before);
      assert.equal(retried.length, 2);
      assert.ok(
        retried.every((c) => !c.created),
        'the voting keys made earlier are reused',
      );
      assert.equal(again.castThisRun, 1);
      assert.equal(again.counties[0]?.voted, 2);
      assert.equal(again.counties[0]?.failed, 1);
      const after = await votes(r, E_NEW, 'pine');
      // The partial voter's retry failed (credential_not_active), but its ballot still sits in two
      // databases, so it stays 'partial_cast' and is still counted once in untallied.
      assert.deepEqual(
        after.voters.map((v) => v.failure).filter((f) => f !== null),
        ['partial_cast'],
      );
      assert.deepEqual(after.tally, { president: { rivers: 1 } });
      assert.equal(after.untallied, 2);
      const sum = Object.values(after.tally.president ?? {}).reduce((a, b) => a + b, 0);
      assert.equal(
        sum + after.untallied,
        after.voters.filter((v) => v.state === 'voted' || v.failure === 'partial_cast').length,
      );
    } finally {
      await r.close();
    }
  });

  it('every processed voter failing is voting_failed; the files keep the failure codes', async () => {
    const r = await rig({
      enrolled: { pine: 3, cedar: 2 },
      behaviour: () => new TierCallError('federal', 'network', null, 'network_error'),
    });
    try {
      const job = await simulateVoting(r.t);
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.code, 'voting_failed');
      const pine = await votes(r, E_NEW, 'pine');
      assert.ok(pine.voters.every((v) => v.state === 'failed' && v.failure === 'network_error'));
      // The voting keys made before the failure are kept for the next press.
      assert.ok(pine.voters.every((v) => v.votingKey !== null));
      assertNoSecretsInLogs(r);
    } finally {
      await r.close();
    }
  });

  it('a ballot that does not verify (manifest_refused) stops the whole job at once', async () => {
    const r = await rig({
      enrolled: { pine: 6 },
      concurrency: 1,
      behaviour: () =>
        new ManifestRefusedError('manifest_differs', "the county's manifest is not federal's"),
    });
    try {
      const job = await simulateVoting(r.t);
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.code, 'manifest_refused');
      assert.match(job.error?.message ?? '', /manifest_differs/);
      assert.equal(r.stub.calls.length, 1, 'no further voter was processed');
    } finally {
      await r.close();
    }
  });

  it('runs at most voteConcurrency flows at once', async () => {
    const r = await rig({
      enrolled: { pine: 10, cedar: 10, harbor: 10 },
      concurrency: 3,
      delayMs: 15,
    });
    try {
      const res = result(await simulateVoting(r.t));
      assert.equal(res.castThisRun, 21);
      assert.ok(r.stub.maxInFlight() <= 3, `max ${r.stub.maxInFlight()}`);
      assert.ok(r.stub.maxInFlight() >= 2, 'flows do run in parallel');
      assert.deepEqual(r.stub.problems, []);
    } finally {
      await r.close();
    }
  });

  it('one job at a time; the status shows progress; the simulated registrar keeps running', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const r = await rig({
      enrolled: { pine: 2 },
      autoApprove: true,
      behaviour: async () => {
        await gate;
        return 'cast' as const;
      },
    });
    try {
      // Setup signs in the registrars, so the automatic registrar starts its passes.
      assert.equal((await r.t.sim.setup()).state, 'succeeded');
      const res = await simRequest(r.t, { method: 'POST', path: '/sim/vote', body: {} });
      assert.equal(res.statusCode, 202);
      await waitFor(() => r.stub.calls.length >= 1);
      for (const path of ['/sim/vote', '/sim/close', '/sim/randomize']) {
        const busy = await simRequest(r.t, { method: 'POST', path, body: {} });
        assert.equal(busy.statusCode, 409, path);
        assert.equal(busy.json<{ error: string }>().error, 'job_running');
      }
      const passes = r.t.sim.status().autoApprove.totals.passes;
      await waitFor(() => r.t.sim.status().autoApprove.totals.passes >= passes + 2, 5_000);
      const v4 = SimStatusSchema.parse((await simRequest(r.t, { path: '/sim/status/v4' })).json());
      assert.equal(v4.job?.kind, 'vote');
      assert.equal(v4.job?.state, 'running');
      assert.match(v4.job?.step ?? '', /^Voting/);
      assert.deepEqual(v4.voting, {
        electionId: E_NEW,
        counties: [
          { countyId: 'pine', target: 1, voted: 0 },
          { countyId: 'cedar', target: 0, voted: 0 },
          { countyId: 'harbor', target: 0, voted: 0 },
        ],
      });
      // The old site's status parses and simply shows no job.
      const v3 = SimStatusV3Schema.parse((await simRequest(r.t, { path: '/sim/status' })).json());
      assert.equal(v3.job, null);
      release();
      await r.t.sim.idle();
      const done = SimStatusSchema.parse(r.t.sim.status());
      assert.equal(done.job?.state, 'succeeded');
      assert.equal(done.voting?.counties[0]?.voted, 1);
      assertNoSecretsInLogs(r);
    } finally {
      release();
      await r.close();
    }
  });

  it('close() interrupts a running vote job', async () => {
    const r = await rig({
      enrolled: { pine: 3 },
      behaviour: (d) =>
        new Promise((_resolve, reject) => {
          // Already aborted (close() raced ahead of this flow): reject now, or it never would.
          if (d.signal?.aborted === true) {
            reject(new Error('aborted'));
            return;
          }
          d.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    });
    try {
      const res = await simRequest(r.t, { method: 'POST', path: '/sim/vote', body: {} });
      assert.equal(res.statusCode, 202);
      await waitFor(() => r.stub.calls.length >= 1);
      await r.t.sim.close();
      assert.equal(r.t.sim.status().job?.error?.code, 'interrupted');
    } finally {
      await r.close();
    }
  });
});

describe('failureCode', () => {
  it('maps any code to [a-z0-9_]{1,64}', () => {
    assert.equal(failureCode('roster_not_stored'), 'roster_not_stored');
    assert.equal(failureCode('HTTP 503!'), 'http_503_');
    assert.equal(failureCode(''), 'failed');
    assert.equal(failureCode('x'.repeat(80)).length, 64);
  });
});
