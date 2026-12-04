// web/src/lib/election-wizard.ts (the election wizard, one step at a time, 2026-12-04): the eight
// steps' marks, details and reachability in every verified state, the default step, `?step=`
// parsing and resolution (no auto-jump), when the default may be chosen (defaultSettled), Back /
// Next labels and reasons, the ready notes, the Register latch; and the
// wizard pages' sources carry no inline style or HTML injection.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  defaultSettled,
  defaultStep,
  ELECTION_STEP_IDS,
  ELECTION_STEP_NAMES,
  electionWizardSteps,
  newElectionBar,
  parseStepParam,
  readyNote,
  registeredForYear,
  resolveStep,
  SETTLE_AFTER_FAILURES,
  stepDocumentTitle,
  stepHeading,
  stepNav,
  UNREACHABLE_REASONS,
  type ElectionStepId,
  type ElectionWizardInput,
  type ElectionWizardStep,
} from '../src/lib/election-wizard.js';
import type { ProgressMark } from '../src/lib/register-flow.js';
import { cfg } from './helpers.js';

const m = (...marks: ProgressMark[]) => marks.map((mark) => ({ mark }));
const SETUP_DONE = m('done', 'done', 'done', 'done', 'done', 'done');
const SETUP_EMPTY = m('current', 'pending', 'pending', 'pending', 'pending', 'pending');
const SETUP_CEREMONY = m('done', 'done', 'done', 'current', 'pending', 'pending');
const SETUP_FAILED = m('failed', 'pending', 'pending', 'pending', 'pending', 'pending');
const base: ElectionWizardInput = {
  state: 'OPEN',
  setup: SETUP_DONE,
  year: 2027,
  registered: 120,
  cheats: 0,
  countStarted: false,
  setupSeenDone: false,
};
const inputOf = (over: Partial<ElectionWizardInput>): ElectionWizardInput => ({ ...base, ...over });
const run = (over: Partial<ElectionWizardInput>) => electionWizardSteps(inputOf(over));
const marks = (s: readonly ElectionWizardStep[]) => s.map((x) => x.mark);
const reach = (s: readonly ElectionWizardStep[]) => s.filter((x) => x.reachable).map((x) => x.id);
const row = (s: readonly ElectionWizardStep[], id: ElectionStepId) => {
  const r = s.find((x) => x.id === id);
  assert.ok(r, id);
  return r;
};
const detail = (s: readonly ElectionWizardStep[], id: ElectionStepId) => row(s, id).detail;
const dflt = (over: Partial<ElectionWizardInput>) => defaultStep(inputOf(over), run(over));

const UNVERIFIED: Partial<ElectionWizardInput> = {
  state: null,
  setup: SETUP_EMPTY,
  registered: null,
  cheats: null,
};
const CLOSED: Partial<ElectionWizardInput> = { state: 'CLOSED', registered: 0, cheats: 0 };
const TALLYING: Partial<ElectionWizardInput> = { state: 'TALLYING', countStarted: true };
const CERTIFIED: Partial<ElectionWizardInput> = { state: 'CERTIFIED', countStarted: true };

describe('electionWizardSteps', () => {
  it('unverified: only Setup can be opened, Setup is in progress', () => {
    const s = run(UNVERIFIED);
    assert.deepEqual(
      s.map((x) => x.id),
      [...ELECTION_STEP_IDS],
    );
    assert.deepEqual(
      s.map((x) => x.label),
      ELECTION_STEP_IDS.map((id) => ELECTION_STEP_NAMES[id]),
    );
    assert.deepEqual(marks(s), [
      'done',
      'current',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    assert.deepEqual(reach(s), ['setup']);
    assert.equal(detail(s, 'create'), 'The election exists.');
    assert.equal(detail(s, 'setup'), '0 of 6 setup checks verified');
    assert.equal(detail(s, 'register'), 'Simulated voters: not known');
    assert.equal(detail(s, 'vote'), 'Opens after setup');
    assert.equal(detail(s, 'cheat'), 'Optional, once voting is open');
    assert.equal(detail(s, 'close'), 'After voting opens');
    assert.equal(detail(s, 'count'), 'After voting closes');
    assert.equal(detail(s, 'results'), 'After the count starts');
    assert.equal(dflt(UNVERIFIED), 'setup');
  });

  it('a failed setup check: no step is in progress after it', () => {
    const over = { ...UNVERIFIED, setup: SETUP_FAILED };
    const s = run(over);
    assert.deepEqual(marks(s), [
      'done',
      'failed',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    assert.ok(!marks(s).includes('current'));
    assert.equal(detail(s, 'setup'), 'A setup check failed in this browser');
    assert.deepEqual(reach(s), ['setup']);
    assert.equal(dflt(over), 'setup');
    const nav = stepNav('setup', s, 0);
    assert.equal(nav.back, null);
    assert.deepEqual(nav.next, {
      id: 'register',
      label: 'Next: Register voters',
      enabled: false,
      reason: UNREACHABLE_REASONS.register,
    });
  });

  it('DRAFT and KEY_CEREMONY: Setup in progress, nothing else reachable', () => {
    const draft = {
      state: 'DRAFT' as const,
      setup: m('done', 'current', 'pending', 'pending', 'pending', 'pending'),
      registered: null,
    };
    const ceremony = { state: 'KEY_CEREMONY' as const, setup: SETUP_CEREMONY, registered: 0 };
    for (const over of [draft, ceremony]) {
      const s = run(over);
      assert.deepEqual(marks(s), [
        'done',
        'current',
        'pending',
        'pending',
        'pending',
        'pending',
        'pending',
        'pending',
      ]);
      assert.deepEqual(reach(s), ['setup']);
      assert.equal(dflt(over), 'setup');
    }
    assert.equal(detail(run(ceremony), 'setup'), '3 of 6 setup checks verified');
  });

  it('KEY_CEREMONY with voters already registered for the year: Register done, not reachable', () => {
    const s = run({ state: 'KEY_CEREMONY', setup: SETUP_CEREMONY, registered: 50 });
    assert.equal(row(s, 'register').mark, 'done');
    assert.equal(row(s, 'register').reachable, false);
    assert.equal(row(s, 'setup').mark, 'current');
  });

  it('OPEN with no registered voters: Register voters is the step', () => {
    const over = { registered: 0 };
    const s = run(over);
    assert.deepEqual(marks(s), [
      'done',
      'done',
      'current',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    assert.deepEqual(reach(s), ['setup', 'register', 'vote', 'cheat', 'close']);
    assert.equal(detail(s, 'register'), 'No simulated voters registered for 2027 yet');
    assert.equal(dflt(over), 'register');
  });

  it('OPEN with registered voters: Vote is the step', () => {
    const s = run({ registered: 120 });
    assert.deepEqual(marks(s), [
      'done',
      'done',
      'done',
      'current',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    assert.equal(detail(s, 'register'), '120 simulated voters registered for 2027');
    assert.equal(
      detail(run({ registered: 1 }), 'register'),
      '1 simulated voter registered for 2027',
    );
    assert.equal(
      detail(run({ registered: 3, year: null }), 'register'),
      '3 simulated voters registered for the year',
    );
    assert.equal(dflt({ registered: 120 }), 'vote');
    assert.equal(dflt({ registered: null }), 'vote');
  });

  it('OPEN with setup not all verified: Register is not reachable, the default is Setup', () => {
    const over = { setup: m('done', 'done', 'done', 'done', 'current', 'done'), registered: 0 };
    const s = run(over);
    assert.equal(row(s, 'register').reachable, false);
    assert.equal(row(s, 'vote').reachable, true);
    assert.equal(dflt(over), 'setup');
    assert.deepEqual(stepNav('vote', s, 0).back, { id: 'setup', label: 'Back: Setup' });
  });

  it('cheats done vs skipped', () => {
    const two = run({ cheats: 2 });
    assert.equal(row(two, 'cheat').mark, 'done');
    assert.equal(detail(two, 'cheat'), '2 cheats');
    assert.equal(row(two, 'vote').mark, 'current');
    assert.equal(detail(run({ cheats: 1 }), 'cheat'), '1 cheat');
    const closed = run({ state: 'CLOSED', cheats: 0, countStarted: false });
    assert.equal(row(closed, 'cheat').mark, 'pending');
    assert.equal(detail(closed, 'cheat'), 'Optional');
    const skipped = run({ ...TALLYING, cheats: 0 });
    assert.equal(row(skipped, 'cheat').mark, 'done');
    assert.equal(detail(skipped, 'cheat'), 'skipped');
    assert.equal(detail(run({ ...TALLYING, cheats: 3 }), 'cheat'), '3 cheats');
    // Not known (no simulator status, or no entry for the election): never claimed as skipped.
    const unknown = run({ ...TALLYING, cheats: null });
    assert.equal(row(unknown, 'cheat').mark, 'done');
    assert.equal(detail(unknown, 'cheat'), 'Closed; the cheats done are not known here');
    assert.equal(detail(run({ cheats: null }), 'cheat'), 'Optional');
  });

  it('CLOSED: Count is the step, Results not yet reachable', () => {
    const s = run(CLOSED);
    assert.deepEqual(marks(s), [
      'done',
      'done',
      'done',
      'done',
      'pending',
      'done',
      'current',
      'pending',
    ]);
    assert.equal(detail(s, 'register'), 'Voting has closed');
    assert.equal(detail(s, 'close'), "Voting closed (federal's record 4 verified)");
    assert.equal(detail(s, 'count'), 'Ready to count');
    assert.deepEqual(reach(s), ['setup', 'register', 'vote', 'cheat', 'close', 'count']);
    assert.equal(dflt(CLOSED), 'count');
  });

  it('TALLYING: counting, Results reachable but not final', () => {
    const s = run(TALLYING);
    assert.deepEqual(marks(s), [
      'done',
      'done',
      'done',
      'done',
      'done',
      'done',
      'current',
      'pending',
    ]);
    assert.equal(detail(s, 'count'), 'Counting (record 5 verified)');
    assert.equal(detail(s, 'results'), 'Not final yet');
    assert.ok(reach(s).includes('results'));
    assert.equal(dflt(TALLYING), 'count');
    // Record 5 verified while the head still reads CLOSED.
    const early = run({ state: 'CLOSED', countStarted: true });
    assert.equal(row(early, 'results').reachable, true);
    assert.equal(detail(early, 'count'), 'Counting (record 5 verified)');
  });

  it('CERTIFIED: every step done, Results the default', () => {
    const s = run(CERTIFIED);
    assert.ok(marks(s).every((x) => x === 'done'));
    assert.equal(detail(s, 'count'), 'Certified (record 6 verified)');
    assert.equal(detail(s, 'results'), 'Final: certified');
    assert.deepEqual(
      reach(s),
      ELECTION_STEP_IDS.filter((id) => id !== 'create'),
    );
    assert.equal(dflt(CERTIFIED), 'results');
  });

  it('a version-1 (pre-5a) election with no simulator entry, another year', () => {
    const over: Partial<ElectionWizardInput> = {
      state: 'CERTIFIED',
      year: 2026,
      registered: null,
      cheats: 0,
      countStarted: true,
    };
    const s = run(over);
    assert.equal(row(s, 'register').mark, 'done');
    assert.equal(detail(s, 'register'), 'Voting has closed');
    assert.equal(row(s, 'cheat').mark, 'done');
    assert.equal(detail(s, 'cheat'), 'skipped');
    assert.equal(dflt(over), 'results');
    const status = { year: { current: 2027 }, voters: [] };
    assert.equal(registeredForYear(cfg, status, 2026), null);
  });

  it('Register voters stays reachable once Setup was seen done (a follower missed a poll)', () => {
    // The followers row is back to in progress (one county did not answer), Setup is not done.
    const flaky = m('done', 'done', 'done', 'done', 'current', 'done');
    const over = { setup: flaky, registered: 0, setupSeenDone: true };
    const s = run(over);
    assert.equal(row(s, 'setup').mark, 'current');
    assert.equal(detail(s, 'setup'), '5 of 6 setup checks verified');
    assert.equal(row(s, 'register').reachable, true);
    assert.equal(dflt(over), 'register');
    assert.equal(stepNav('setup', s, 0).next?.enabled, true);
    // Never seen done: as before.
    assert.equal(row(run({ setup: flaky, registered: 0 }), 'register').reachable, false);
    assert.equal(dflt({ setup: flaky, registered: 0 }), 'setup');
  });

  it('never produces the held mark', () => {
    for (const over of [UNVERIFIED, CLOSED, TALLYING, CERTIFIED, { registered: 0 }]) {
      assert.ok(!marks(run(over)).includes('held'));
    }
  });
});

describe('registeredForYear', () => {
  const voters = [
    { countyId: 'pine', defaultTarget: 10, registered: 4 },
    { countyId: 'cedar', defaultTarget: 5, registered: 5 },
    { countyId: 'not-a-county', defaultTarget: 99, registered: 99 },
  ];
  it('counts only the demo current year, only configured counties', () => {
    assert.equal(registeredForYear(cfg, null, 2027), null);
    assert.equal(registeredForYear(cfg, { year: { current: 2027 }, voters }, null), null);
    assert.equal(registeredForYear(cfg, { year: { current: 2028 }, voters }, 2027), null);
    assert.equal(registeredForYear(cfg, { year: { current: 2027 }, voters }, 2027), 9);
    assert.equal(registeredForYear(cfg, { year: { current: 2027 }, voters: [] }, 2027), 0);
  });
});

describe('parseStepParam', () => {
  it('accepts exactly the eight ids', () => {
    for (const id of ELECTION_STEP_IDS) assert.equal(parseStepParam(id), id);
    for (const bad of [null, '', 'VOTE', ' vote', 'results/', '__proto__', 'constructor']) {
      assert.equal(parseStepParam(bad), null, String(bad));
    }
  });
});

describe('resolveStep', () => {
  const closedSteps = run(CLOSED);
  const resolve = (
    param: string | null,
    settled: boolean,
    steps: readonly ElectionWizardStep[] = closedSteps,
    shownBefore: ElectionStepId | null = null,
  ) => resolveStep({ param, settled, steps, fallback: 'count', shownBefore });

  it('waits until settled when the URL names no reachable step', () => {
    assert.deepEqual(resolve(null, false), { shown: null, replace: null });
    assert.deepEqual(resolve('setup', false), { shown: 'setup', replace: null });
    assert.deepEqual(resolve('vote', false, run(UNVERIFIED)), { shown: null, replace: null });
  });

  it('replaces an absent, unknown or unreachable step with the default', () => {
    assert.deepEqual(resolve(null, true), { shown: 'count', replace: 'count' });
    assert.deepEqual(resolve('bogus', true), { shown: 'count', replace: 'count' });
    assert.deepEqual(resolve('create', true), { shown: 'count', replace: 'count' });
    assert.deepEqual(resolve('results', true), { shown: 'count', replace: 'count' });
    assert.deepEqual(resolve('count', true), { shown: 'count', replace: null });
  });

  it('never moves away from the step on screen (no auto-jump)', () => {
    const notReachable = run({ setup: m('done', 'done', 'done', 'done', 'current', 'done') });
    assert.equal(row(notReachable, 'register').reachable, false);
    assert.deepEqual(resolve('register', true, notReachable, 'register'), {
      shown: 'register',
      replace: null,
    });
    assert.deepEqual(resolve('register', true, notReachable, 'vote'), {
      shown: 'count',
      replace: 'count',
    });
    // The state moved on (CLOSED: the default would be Count) while Vote is on screen.
    assert.deepEqual(resolve('vote', true, closedSteps, 'vote'), { shown: 'vote', replace: null });
    assert.deepEqual(resolve('vote', true, closedSteps), { shown: 'vote', replace: null });
  });
});

describe('stepHeading and stepDocumentTitle', () => {
  it('numbers the steps and keeps names as plain text', () => {
    assert.equal(stepHeading('create'), 'Step 1 of 8: Create');
    assert.equal(stepHeading('setup'), 'Step 2 of 8: Setup');
    assert.equal(stepHeading('cheat'), 'Step 5 of 8: Cheat (optional)');
    assert.equal(stepHeading('results'), 'Step 8 of 8: Results');
    assert.equal(stepDocumentTitle('vote', '<img src=x> 2027'), 'Vote · <img src=x> 2027');
  });
});

describe('stepNav', () => {
  const open = run({});
  it('labels Back and Next, never skipping a step', () => {
    assert.deepEqual(stepNav('create', open, 0), { back: null, next: null });
    const setup = stepNav('setup', open, 0);
    assert.equal(setup.back, null);
    assert.deepEqual(setup.next, {
      id: 'register',
      label: 'Next: Register voters',
      enabled: true,
      reason: null,
    });
    const register = stepNav('register', open, 0);
    assert.deepEqual(register.back, { id: 'setup', label: 'Back: Setup' });
    assert.equal(register.next?.label, 'Next: Vote');
    assert.equal(register.next?.enabled, true);
    const vote = stepNav('vote', open, 0);
    assert.equal(vote.back?.label, 'Back: Register voters');
    assert.deepEqual(vote.next, {
      id: 'cheat',
      label: 'Next: Cheat (optional)',
      enabled: true,
      reason: null,
    });
  });

  it('Cheat: Skip cheating until a cheat was done', () => {
    assert.equal(stepNav('cheat', open, 0).next?.label, 'Skip cheating');
    assert.equal(stepNav('cheat', open, null).next?.label, 'Skip cheating');
    const done = stepNav('cheat', open, 1);
    assert.equal(done.next?.label, 'Next: Close voting');
    assert.equal(done.next?.id, 'close');
    assert.deepEqual(done.back, { id: 'vote', label: 'Back: Vote' });
  });

  it('disables Next with the verified fact it waits for', () => {
    assert.deepEqual(stepNav('close', open, 0).next, {
      id: 'count',
      label: 'Next: Count',
      enabled: false,
      reason: UNREACHABLE_REASONS.count,
    });
    const closed = stepNav('close', run(CLOSED), 0).next;
    assert.equal(closed?.enabled, true);
    assert.equal(closed?.reason, null);
    assert.deepEqual(stepNav('count', run(CLOSED), 0).next, {
      id: 'results',
      label: 'Next: Results',
      enabled: false,
      reason: UNREACHABLE_REASONS.results,
    });
    assert.equal(stepNav('count', run(TALLYING), 0).next?.enabled, true);
    const results = stepNav('results', run(CERTIFIED), 0);
    assert.equal(results.next, null);
    assert.deepEqual(results.back, { id: 'count', label: 'Back: Count' });
  });

  it('gives the reasons in words', () => {
    assert.equal(
      UNREACHABLE_REASONS.count,
      "Available once voting has closed: federal's signed record 4, verified in this browser.",
    );
    assert.equal(
      UNREACHABLE_REASONS.register,
      'Register voters opens once every setup check is verified in this browser.',
    );
    assert.equal(
      UNREACHABLE_REASONS.results,
      "Available once the count has started: federal's signed record 5, verified in this browser.",
    );
  });
});

describe('readyNote', () => {
  const note = (shown: ElectionStepId, over: Partial<ElectionWizardInput>) =>
    readyNote(shown, inputOf(over), run(over));
  it('says when a later step became possible', () => {
    assert.deepEqual(note('setup', { setup: SETUP_DONE }), {
      text: 'Setup is complete: every check is verified in this browser.',
      target: 'register',
    });
    assert.equal(note('setup', { state: 'KEY_CEREMONY', setup: SETUP_CEREMONY }), null);
    for (const shown of ['register', 'vote', 'cheat', 'close'] as const) {
      assert.equal(note(shown, {}), null, shown);
      assert.equal(note(shown, CLOSED)?.target, 'count', shown);
    }
    assert.equal(
      note('close', CLOSED)?.text,
      "Voting has closed: federal's record 4 is verified in this browser, so the count can start.",
    );
    assert.equal(note('count', TALLYING), null);
    assert.deepEqual(note('count', CERTIFIED), {
      text: "The election is certified: federal's record 6 is verified in this browser.",
      target: 'results',
    });
    for (const over of [UNVERIFIED, {}, CLOSED, TALLYING, CERTIFIED]) {
      assert.equal(note('results', over), null);
      assert.equal(note('create', over), null);
    }
  });

  it('says only what is true now once the count started or the election is certified', () => {
    for (const shown of ['register', 'vote', 'cheat', 'close'] as const) {
      assert.deepEqual(
        note(shown, TALLYING),
        {
          text: "The count has started: federal's record 5 is verified in this browser.",
          target: 'count',
        },
        shown,
      );
      // Record 5 verified while the head still reads CLOSED.
      assert.equal(note(shown, { state: 'CLOSED', countStarted: true })?.target, 'count', shown);
      assert.deepEqual(
        note(shown, CERTIFIED),
        {
          text: "The election is certified: federal's record 6 is verified in this browser.",
          target: 'results',
        },
        shown,
      );
      for (const over of [TALLYING, CERTIFIED]) {
        assert.doesNotMatch(note(shown, over)?.text ?? '', /can start/, shown);
      }
    }
  });
});

describe('defaultSettled', () => {
  const settled = (over: Partial<Parameters<typeof defaultSettled>[0]>) =>
    defaultSettled({
      deployed: true,
      verified: true,
      failedPolls: 0,
      okPolls: 1,
      state: 'OPEN',
      registerReachable: true,
      simAvailable: true,
      simKnown: true,
      simFailed: false,
      ...over,
    });
  it('settles at once when the federal tier is not deployed', () => {
    assert.equal(settled({ deployed: false, verified: false, okPolls: 0, state: null }), true);
  });
  it('waits for a verified record; only repeated failures settle without one', () => {
    const none = { verified: false, okPolls: 0, state: null };
    assert.equal(settled({ ...none, failedPolls: 0 }), false);
    assert.equal(settled({ ...none, failedPolls: 1 }), false);
    assert.equal(settled({ ...none, failedPolls: SETTLE_AFTER_FAILURES - 1 }), false);
    assert.equal(settled({ ...none, failedPolls: SETTLE_AFTER_FAILURES }), true);
    // Verified once, then a failure: the verified record still decides.
    assert.equal(settled({ state: 'CERTIFIED', failedPolls: 1 }), true);
  });
  it('a non-OPEN election settles on its verified state alone', () => {
    for (const state of [
      null,
      'DRAFT',
      'KEY_CEREMONY',
      'CLOSED',
      'TALLYING',
      'CERTIFIED',
    ] as const) {
      assert.equal(
        settled({ state, simKnown: false, simFailed: false, registerReachable: false }),
        true,
        String(state),
      );
    }
  });
  it("OPEN waits for the simulator's registered count, or to know it will not come", () => {
    assert.equal(settled({ simKnown: false }), false);
    assert.equal(settled({ simKnown: false, simFailed: true }), true);
    assert.equal(settled({ simKnown: false, simAvailable: false }), true);
    assert.equal(settled({ simKnown: true }), true);
  });
  it('OPEN with Register voters not reachable waits one more federal poll', () => {
    assert.equal(settled({ registerReachable: false, okPolls: 1 }), false);
    assert.equal(settled({ registerReachable: false, okPolls: 2 }), true);
    assert.equal(settled({ registerReachable: true, okPolls: 1 }), true);
  });
});

describe('newElectionBar', () => {
  it('Create in progress, nothing reachable', () => {
    const s = newElectionBar();
    assert.deepEqual(
      s.map((x) => x.id),
      [...ELECTION_STEP_IDS],
    );
    assert.deepEqual(marks(s), ['current', ...Array<ProgressMark>(7).fill('pending')]);
    assert.deepEqual(reach(s), []);
    assert.deepEqual(
      s.map((x) => x.label),
      Object.values(ELECTION_STEP_NAMES),
    );
  });
});

describe('the wizard pages', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const page = read('../src/pages/ElectionWizardPage.tsx');
  it('carry no inline style or HTML injection', () => {
    for (const src of [
      page,
      read('../src/pages/NewElectionPage.tsx'),
      read('../src/components/ProgressSteps.tsx'),
    ]) {
      assert.doesNotMatch(src, /style=\{/);
      assert.doesNotMatch(src, /dangerouslySetInnerHTML/);
    }
  });
  it('keys the election page by the election only (a step change keeps its polls)', () => {
    assert.ok(page.includes('key={param}'));
  });
});
