// Phase 4b spec 5.5/5.6: the ballot page keeps the choice, the ballot randomness, the alias and
// the receipt in page memory only. A source scan: none of the voting files of the website touches
// a browser store or the session-saving helper.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const FILES = [
  'lib/ballot-flow.ts',
  'lib/voting.ts',
  'lib/check-vote.ts',
  'pages/BallotPage.tsx',
  'pages/CheckVotePage.tsx',
  'components/ConfirmationLines.tsx',
  'components/SecurityChecklist.tsx',
];

const FORBIDDEN = [
  'sessionStorage',
  'localStorage',
  'indexedDB',
  'document.cookie',
  'saveSession',
  'KeyValueStore',
  'caches.open',
];

describe('nothing of a ballot is stored in the browser', () => {
  for (const file of FILES) {
    it(`${file} uses no browser storage`, () => {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      for (const word of FORBIDDEN) {
        assert.ok(!text.includes(word), `${file} mentions ${word}`);
      }
    });
  }
});

// Phase 5a: the two wizards. The election wizard's files store nothing at all. The voting wizard
// (and its registration steps) use only the existing keys through the existing helpers: the status
// handle and resume marker of a register-mode application, and the voter session (useSession).
// Never the identity, a code, a recovery application's token, the choice or ballot randomness.
const NO_STORAGE = [
  'lib/vote-wizard.ts',
  'lib/elections.ts',
  'lib/demo-year.ts',
  'pages/ElectionsPage.tsx',
  'pages/NewElectionPage.tsx',
  'pages/ElectionWizardPage.tsx',
  'components/SimJob.tsx',
  'components/RegisterSteps.tsx',
  'use-sim-status.ts',
  'use-demo-year.ts',
];

describe('the wizards store nothing new in the browser', () => {
  for (const file of NO_STORAGE) {
    it(`${file} uses no browser storage`, () => {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      for (const word of [...FORBIDDEN, 'saveApplication', 'saveRegisterFlow', 'store.setItem']) {
        assert.ok(!text.includes(word), `${file} mentions ${word}`);
      }
    });
  }

  it('the voting wizard page uses only the existing storage helpers', () => {
    const text = readFileSync(new URL('../src/pages/VoteWizardPage.tsx', import.meta.url), 'utf8');
    for (const word of [
      'sessionStorage',
      'localStorage',
      'indexedDB',
      'document.cookie',
      'caches.open',
      'setItem(',
      'saveSession',
    ]) {
      assert.ok(!text.includes(word), `VoteWizardPage mentions ${word}`);
    }
    const imported = /import \{([^}]*)\} from '\.\.\/lib\/storage\.js';/.exec(text)?.[1] ?? '';
    const names = imported
      .split(',')
      .map((n) => n.trim())
      .filter((n) => n !== '');
    assert.deepEqual(names.sort(), [
      'clearRegisterFlow',
      'loadSession',
      'resumeApplication',
      'saveApplication',
      'saveRegisterFlow',
    ]);
    // A recovery application's handle is never saved: saveApplication appears once, in the
    // register-mode branch after the recovery branch returned.
    assert.equal(text.split('saveApplication(').length - 1, 1);
    const recoverBranch = text.slice(
      text.indexOf('if (recover) {'),
      text.indexOf('saveApplication('),
    );
    assert.ok(recoverBranch.includes('return;'));
  });
});
