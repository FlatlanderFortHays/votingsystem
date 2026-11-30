import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { listTiers } from '@vs/shared';
import {
  countyChoices,
  isTierDeployed,
  NOT_DEPLOYED_MESSAGE,
  TierNotDeployedError,
  tierBaseUrl,
} from '../src/lib/tiers.js';
import { describeError } from '../src/lib/messages.js';
import { cfg, deployedConfig } from './helpers.js';

describe('tierBaseUrl', () => {
  it('maps every tier to the Vite proxy path in dev', () => {
    for (const tier of listTiers(cfg)) {
      const expected = tier.kind === 'federal' ? '/api/federal' : `/api/${tier.kind}/${tier.id}`;
      assert.equal(tierBaseUrl(cfg, tier.id, 'dev'), expected);
    }
    assert.equal(tierBaseUrl(cfg, 'pine', 'dev'), '/api/county/pine');
    assert.equal(tierBaseUrl(cfg, 'aurora', 'dev'), '/api/state/aurora');
  });

  it('uses publicUrl without the trailing slash in production', () => {
    const c = deployedConfig();
    assert.equal(tierBaseUrl(c, 'pine', 'production'), 'https://pine.tiers.example');
    assert.equal(tierBaseUrl(c, 'federal', 'production'), 'https://federal.tiers.example');
  });

  it('throws TierNotDeployedError when publicUrl is null in production', () => {
    const c = deployedConfig(['cedar']);
    assert.throws(
      () => tierBaseUrl(c, 'cedar', 'production'),
      (err: unknown) => {
        assert.ok(err instanceof TierNotDeployedError);
        assert.equal(err.tierId, 'cedar');
        return true;
      },
    );
    assert.equal(isTierDeployed(c, 'cedar', 'production'), false);
    assert.equal(isTierDeployed(c, 'pine', 'production'), true);
    assert.equal(isTierDeployed(c, 'cedar', 'dev'), true);
    assert.equal(describeError(new TierNotDeployedError('cedar')), NOT_DEPLOYED_MESSAGE);
  });

  it('rejects an unknown tier', () => {
    assert.throws(() => tierBaseUrl(cfg, 'nowhere', 'dev'));
  });

  it('lists the counties in config order', () => {
    const ids = countyChoices(cfg).map((c) => c.id);
    assert.deepEqual(
      ids,
      cfg.states.flatMap((s) => s.counties.map((c) => c.id)),
    );
  });
});
