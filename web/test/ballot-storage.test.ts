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
