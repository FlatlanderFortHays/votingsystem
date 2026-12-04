// web/src/lib/checks.ts (Phase 5b spec 9.2, 10.4): which of the election page's Phase 5b sections
// show, for every verified state and condition. Cheating checks from OPEN on; Simulate cheating
// while OPEN or CLOSED before the count (disabled with a note when the server has no cheat
// callback, the election has 10 cheats, or a job runs); Count from CLOSED on; Totals from TALLYING.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ElectionState } from '@vs/shared';
import {
  CHEAT_LIMIT_NOTE,
  CHEAT_OFF_NOTE,
  electionSections,
  JOB_RUNNING_NOTE,
  NO_SIM_NOTE,
} from '../src/lib/checks.js';

const base = {
  simAvailable: true,
  cheatAvailable: true,
  jobRunning: false,
  cheatsDone: 0,
  countStarted: false,
};
const STATES: (ElectionState | null)[] = [
  null,
  'DRAFT',
  'KEY_CEREMONY',
  'OPEN',
  'CLOSED',
  'TALLYING',
  'CERTIFIED',
];

describe('electionSections', () => {
  it('shows each section from its state on', () => {
    const shown = STATES.map((state) => {
      const s = electionSections({
        ...base,
        state,
        countStarted: state === 'TALLYING' || state === 'CERTIFIED',
      });
      return [state, s.checks.show, s.cheat.show, s.count.show, s.totals.show];
    });
    assert.deepEqual(shown, [
      [null, false, false, false, false],
      ['DRAFT', false, false, false, false],
      ['KEY_CEREMONY', false, false, false, false],
      ['OPEN', true, true, false, false],
      ['CLOSED', true, true, true, false],
      ['TALLYING', true, false, true, true],
      ['CERTIFIED', true, false, true, true],
    ]);
  });

  it('enables Simulate cheating only when it can run', () => {
    const cheat = (over: Partial<typeof base>, state: ElectionState = 'OPEN') =>
      electionSections({ ...base, state, ...over }).cheat;
    assert.deepEqual(cheat({}), { show: true, enabled: true, note: null });
    assert.deepEqual(cheat({}, 'CLOSED'), { show: true, enabled: true, note: null });
    assert.deepEqual(cheat({ cheatAvailable: false }), {
      show: true,
      enabled: false,
      note: CHEAT_OFF_NOTE,
    });
    assert.equal(CHEAT_OFF_NOTE, 'Simulated cheating is off on this server.');
    assert.deepEqual(cheat({ cheatsDone: 10 }), {
      show: true,
      enabled: false,
      note: CHEAT_LIMIT_NOTE,
    });
    assert.equal(CHEAT_LIMIT_NOTE, 'This election already has 10 simulated cheats, the limit.');
    assert.deepEqual(cheat({ cheatsDone: 9 }), cheat({}));
    assert.deepEqual(cheat({ jobRunning: true }), {
      show: true,
      enabled: false,
      note: JOB_RUNNING_NOTE,
    });
    assert.deepEqual(cheat({ simAvailable: false }), {
      show: true,
      enabled: false,
      note: NO_SIM_NOTE,
    });
    // A CLOSED election whose count started (record 5 verified, the head not yet) hides it.
    assert.equal(cheat({ countStarted: true }, 'CLOSED').show, false);
  });

  it('Count is enabled unless a job runs or there is no simulator; Totals once counting', () => {
    const s = (over: Partial<typeof base>, state: ElectionState) =>
      electionSections({ ...base, state, ...over });
    assert.deepEqual(s({}, 'CLOSED').count, { show: true, enabled: true, note: null });
    assert.deepEqual(s({ jobRunning: true }, 'TALLYING').count, {
      show: true,
      enabled: false,
      note: JOB_RUNNING_NOTE,
    });
    assert.deepEqual(s({ simAvailable: false }, 'CERTIFIED').count, {
      show: true,
      enabled: false,
      note: NO_SIM_NOTE,
    });
    assert.equal(s({ countStarted: true }, 'CLOSED').totals.show, true);
    assert.deepEqual(s({}, 'TALLYING').totals, { show: true, enabled: true, note: null });
    // The checks never depend on the simulator.
    assert.deepEqual(s({ simAvailable: false, cheatAvailable: false }, 'OPEN').checks, {
      show: true,
      enabled: true,
      note: null,
    });
  });
});
