// K_states reaches the state tiers only (spec 1.6, 11.9): planInstances strips STATES_FP_KEY from
// the shared env and hands it back to aurora and borealis alone. No tier is started here.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { envSuffix, listTiers } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { planInstances } from '../src/launcher.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const OPTIONS = { configPath: '/tmp/vs/jurisdictions.json', keysDir: '/tmp/vs/keys' };
const STATES_KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';

function env(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = { PATH: '/usr/bin', ...extra };
  for (const t of listTiers(cfg)) {
    out[`DATABASE_URL_${envSuffix(t.id)}`] = `postgres://${t.id}_app@127.0.0.1/${t.database}`;
  }
  return out;
}

describe('planInstances and STATES_FP_KEY', () => {
  test('only the state tiers receive the key', () => {
    const { instances } = planInstances(cfg, env({ STATES_FP_KEY: STATES_KEY }), OPTIONS);
    assert.equal(instances.length, 6);
    const holders = instances.filter((i) => i.env.STATES_FP_KEY !== undefined).map((i) => i.tierId);
    assert.deepEqual(holders, ['aurora', 'borealis']);
    for (const i of instances) {
      if (i.kind === 'state') assert.equal(i.env.STATES_FP_KEY, STATES_KEY);
      // No other variable carries it under another name either.
      else assert.ok(!Object.values(i.env).includes(STATES_KEY), i.tierId);
    }
  });

  test('an unset or empty key is passed to nobody', () => {
    for (const e of [env(), env({ STATES_FP_KEY: '' })]) {
      const { instances } = planInstances(cfg, e, OPTIONS);
      assert.ok(instances.every((i) => !('STATES_FP_KEY' in i.env)));
    }
  });

  test('--only federal,pine never sees it', () => {
    const { instances } = planInstances(cfg, env({ STATES_FP_KEY: STATES_KEY }), {
      ...OPTIONS,
      only: ['federal', 'pine'],
    });
    assert.deepEqual(
      instances.map((i) => i.tierId),
      ['federal', 'pine'],
    );
    assert.ok(instances.every((i) => !('STATES_FP_KEY' in i.env)));
  });
});
