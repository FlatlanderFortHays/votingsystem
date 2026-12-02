import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { listTiers } from '@vs/shared';
import {
  countyChoices,
  isTierDeployed,
  NOT_DEPLOYED_MESSAGE,
  resolveApiTarget,
  simBaseUrl,
  TierNotDeployedError,
  tierBaseUrl,
  type ApiTarget,
} from '../src/lib/tiers.js';
import { describeError } from '../src/lib/messages.js';
import { cfg, deployedConfig } from './helpers.js';

const ORIGIN = 'https://api.example.test';
const DEV: ApiTarget = { mode: 'dev', apiOrigin: null };
const PROD: ApiTarget = { mode: 'production', apiOrigin: null };
const HOSTED: ApiTarget = { mode: 'production', apiOrigin: ORIGIN };

const proxyPath = (kind: string, id: string): string =>
  kind === 'federal' ? '/api/federal' : `/api/${kind}/${id}`;

describe('tierBaseUrl', () => {
  it('maps every tier to the Vite proxy path in dev', () => {
    for (const tier of listTiers(cfg)) {
      assert.equal(tierBaseUrl(cfg, tier.id, DEV), proxyPath(tier.kind, tier.id));
    }
    assert.equal(tierBaseUrl(cfg, 'pine', DEV), '/api/county/pine');
    assert.equal(tierBaseUrl(cfg, 'aurora', DEV), '/api/state/aurora');
  });

  it('ignores an API origin in dev (the Vite proxy serves the same paths)', () => {
    assert.equal(tierBaseUrl(cfg, 'pine', { mode: 'dev', apiOrigin: ORIGIN }), '/api/county/pine');
    assert.equal(simBaseUrl({ mode: 'dev', apiOrigin: ORIGIN }), '/sim');
  });

  it('puts every tier under the API origin in production when one is set', () => {
    for (const tier of listTiers(cfg)) {
      assert.equal(tierBaseUrl(cfg, tier.id, HOSTED), `${ORIGIN}${proxyPath(tier.kind, tier.id)}`);
      assert.equal(isTierDeployed(cfg, tier.id, HOSTED), true);
    }
    // publicUrl is ignored when the API origin is set
    assert.equal(tierBaseUrl(deployedConfig(), 'pine', HOSTED), `${ORIGIN}/api/county/pine`);
  });

  it('uses publicUrl without the trailing slash in production without an API origin', () => {
    const c = deployedConfig();
    assert.equal(tierBaseUrl(c, 'pine', PROD), 'https://pine.tiers.example');
    assert.equal(tierBaseUrl(c, 'federal', PROD), 'https://federal.tiers.example');
  });

  it('throws TierNotDeployedError when publicUrl is null and no API origin is set', () => {
    const c = deployedConfig(['cedar']);
    assert.throws(
      () => tierBaseUrl(c, 'cedar', PROD),
      (err: unknown) => {
        assert.ok(err instanceof TierNotDeployedError);
        assert.equal(err.tierId, 'cedar');
        return true;
      },
    );
    assert.equal(isTierDeployed(c, 'cedar', PROD), false);
    assert.equal(isTierDeployed(c, 'pine', PROD), true);
    assert.equal(isTierDeployed(c, 'cedar', DEV), true);
    assert.equal(isTierDeployed(cfg, 'federal', PROD), false); // the repo config: nothing deployed
    assert.equal(describeError(new TierNotDeployedError('cedar')), NOT_DEPLOYED_MESSAGE);
    assert.match(NOT_DEPLOYED_MESSAGE, /npm run demo/);
  });

  it('rejects an unknown tier', () => {
    assert.throws(() => tierBaseUrl(cfg, 'nowhere', DEV));
    assert.throws(() => tierBaseUrl(cfg, 'nowhere', HOSTED));
  });

  it('lists the counties in config order', () => {
    const ids = countyChoices(cfg).map((c) => c.id);
    assert.deepEqual(
      ids,
      cfg.states.flatMap((s) => s.counties.map((c) => c.id)),
    );
  });
});

describe('simBaseUrl', () => {
  it('is /sim in dev, <origin>/sim with an API origin, and null without one', () => {
    assert.equal(simBaseUrl(DEV), '/sim');
    assert.equal(simBaseUrl(HOSTED), `${ORIGIN}/sim`);
    assert.equal(simBaseUrl(PROD), null);
  });
});

describe('resolveApiTarget (review F4)', () => {
  const SITE = cfg.web.production.origin;
  const at = (pageOrigin: string, apiOrigin: string | null = ORIGIN, dev = false) =>
    resolveApiTarget({ dev, apiOrigin, pageOrigin, siteOrigin: SITE });

  it('the site itself uses the API origin; no API origin stays not deployed', () => {
    assert.deepEqual(at(SITE), HOSTED);
    assert.deepEqual(at(SITE, null), PROD);
    assert.deepEqual(at('http://localhost:5173', ORIGIN, true), DEV);
  });

  it('a copy at another origin (a per-deployment URL) makes no API call and links to the site', () => {
    const elsewhere = at('https://0123abcd.votingsystem-61a.pages.dev');
    assert.deepEqual(elsewhere, { mode: 'production', apiOrigin: null, siteUrl: `${SITE}/` });
    assert.equal(simBaseUrl(elsewhere), null, 'no /sim call');
    for (const t of listTiers(cfg)) assert.equal(isTierDeployed(cfg, t.id, elsewhere), false);
    // Without an API origin there is nothing to point at: the usual not-deployed notice.
    assert.deepEqual(at('https://0123abcd.votingsystem-61a.pages.dev', null), PROD);
  });
});
