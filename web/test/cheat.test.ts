// web/src/lib/cheat.ts (Phase 5b spec 9.2, 10.4): Simulate cheating's form checks, the POST
// /sim/cheat body (toss names no team; stuff and edit name one), the database it writes into, the
// confirm text exactly, and the list of cheats done (team names are untrusted text).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SIM_CHEAT, type SimCheatView } from '@vs/shared';
import {
  CHEAT_METHODS,
  cheatConfirmText,
  cheatEntryText,
  cheatFormIssues,
  cheatRequest,
  cheatTargetName,
  parseCheatCount,
  type CheatForm,
} from '../src/lib/cheat.js';
import { cfg } from './helpers.js';

const teams = [{ optionId: 'rivers' }, { optionId: 'summit' }];
const form = (over: Partial<CheatForm> = {}): CheatForm => ({
  method: 'stuff',
  countyId: 'pine',
  optionId: 'rivers',
  count: '12',
  ...over,
});

describe('the three methods', () => {
  it('names each method, whose database it writes and what should catch it', () => {
    assert.deepEqual(
      CHEAT_METHODS.map((m) => [m.method, m.label, m.who]),
      [
        ['stuff', 'A county stuffs ballots', 'county'],
        ['toss', 'A county tosses ballots', 'county'],
        ['edit', 'A state edits stored ballots', 'state'],
      ],
    );
    assert.match(CHEAT_METHODS[0]?.description ?? '', /no voter's passkey signature/);
    assert.match(CHEAT_METHODS[1]?.description ?? '', /append-only guard for one transaction/);
    assert.match(CHEAT_METHODS[2]?.expect ?? '', /no longer match their tracking codes/);
  });
});

describe('the form', () => {
  it('accepts a valid form and builds the request', () => {
    assert.deepEqual(cheatFormIssues(form(), teams, cfg), []);
    assert.deepEqual(cheatRequest('sim-1', form()), {
      electionId: 'sim-1',
      method: 'stuff',
      countyId: 'pine',
      optionId: 'rivers',
      count: 12,
    });
    assert.deepEqual(cheatRequest('sim-1', form({ method: 'edit', count: ' 50 ' })), {
      electionId: 'sim-1',
      method: 'edit',
      countyId: 'pine',
      optionId: 'rivers',
      count: 50,
    });
  });

  it('toss names no team whatever the form holds', () => {
    assert.deepEqual(cheatFormIssues(form({ method: 'toss', optionId: '' }), teams), []);
    assert.deepEqual(cheatRequest('sim-1', form({ method: 'toss', count: '1' })), {
      electionId: 'sim-1',
      method: 'toss',
      countyId: 'pine',
      optionId: null,
      count: 1,
    });
  });

  it('refuses a count outside 1 to 50, a missing team or county, an unknown team', () => {
    for (const bad of ['0', '51', '', '1.5', '-3', 'ten', '1e1']) {
      assert.equal(parseCheatCount(bad), null, bad);
      assert.deepEqual(
        cheatFormIssues(form({ count: bad }), teams).map((i) => i.field),
        ['count'],
        bad,
      );
      assert.equal(cheatRequest('sim-1', form({ count: bad })), null, bad);
    }
    assert.equal(parseCheatCount(String(SIM_CHEAT.maxBallots)), 50);
    assert.equal(
      cheatFormIssues(form({ count: '0' }), teams)[0]?.message,
      'Enter a whole number from 1 to 50.',
    );
    assert.deepEqual(
      cheatFormIssues(form({ optionId: '' }), teams).map((i) => [i.field, i.message]),
      [['optionId', 'Choose a team.']],
    );
    assert.deepEqual(
      cheatFormIssues(form({ method: 'edit', optionId: 'meadow' }), teams).map((i) => i.field),
      ['optionId'],
    );
    assert.deepEqual(
      cheatFormIssues(form({ countyId: '' }), teams).map((i) => i.field),
      ['countyId'],
    );
    assert.deepEqual(
      cheatFormIssues(form({ countyId: 'atlantis' }), teams, cfg).map((i) => i.field),
      ['countyId'],
    );
    assert.equal(cheatRequest('sim-1', form({ optionId: '' })), null);
    assert.equal(cheatRequest('sim-1', form({ countyId: '' })), null);
  });
});

describe('the target and the confirm text', () => {
  it('a county writes its own database; an edit writes its state copy', () => {
    assert.equal(cheatTargetName(cfg, { method: 'stuff', countyId: 'pine' }), 'Pine County');
    assert.equal(cheatTargetName(cfg, { method: 'toss', countyId: 'harbor' }), 'Harbor County');
    assert.equal(cheatTargetName(cfg, { method: 'edit', countyId: 'pine' }), 'State of Aurora');
    assert.equal(cheatTargetName(cfg, { method: 'edit', countyId: 'harbor' }), 'State of Borealis');
  });

  it('says exactly what the confirm dialog says', () => {
    assert.equal(
      cheatConfirmText('Dallas County'),
      "This writes straight into Dallas County's database, as a dishonest insider would. Only a " +
        'demo reset undoes it.',
    );
  });
});

describe('cheatEntryText', () => {
  const labels = new Map([
    ['rivers', 'Blue <b>Herons</b>'],
    ['summit', 'Red Foxes'],
  ]);
  const at = new Date(2026, 11, 4, 12, 3).toISOString(); // local 12:03
  const view = (over: Partial<SimCheatView>): SimCheatView => ({
    method: 'stuff',
    tierId: 'pine',
    countyId: 'pine',
    optionId: 'rivers',
    requested: 12,
    affected: 12,
    at,
    ...over,
  });

  it('describes each cheat done, team names as plain text', () => {
    assert.equal(
      cheatEntryText(cfg, view({}), labels),
      '12:03 · Pine County stuffed 12 ballots for Blue <b>Herons</b> (12 written)',
    );
    assert.equal(
      cheatEntryText(
        cfg,
        view({ method: 'toss', optionId: null, requested: 5, affected: 4 }),
        labels,
      ),
      '12:03 · Pine County tossed 5 ballots (4 deleted)',
    );
    assert.equal(
      cheatEntryText(
        cfg,
        view({ method: 'edit', tierId: 'aurora', optionId: 'summit', requested: 3, affected: 3 }),
        labels,
      ),
      "12:03 · State of Aurora edited 3 of Pine County's ballots for Red Foxes (3 rewritten)",
    );
    assert.equal(
      cheatEntryText(cfg, view({ requested: 1, affected: 1, optionId: 'unknown' }), labels),
      '12:03 · Pine County stuffed 1 ballot for unknown (1 written)',
    );
  });
});
