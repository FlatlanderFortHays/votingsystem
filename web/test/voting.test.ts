// web/src/lib/voting.ts (Phase 4b spec 5.2): the voting client's environment for this page (tier
// URLs in dev, in production with an API origin, and on a copy of the site served from another
// address), the RP ID, plain words for every voting error code of spec 4.5-4.9 (and the client's
// own kinds and the manifest refusals), describeError's delegation, and the three line labels.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AbortedError,
  ManifestRefusedError,
  TierCallError,
  type FetchLike,
} from '@vs/voting-client';
import { describeError } from '../src/lib/messages.js';
import { resolveApiTarget, TierNotDeployedError, type ApiTarget } from '../src/lib/tiers.js';
import {
  isPasskeyNotAllowed,
  MANIFEST_REFUSED_TEXT,
  tierLineLabels,
  VOTING_MESSAGES,
  votingEnv,
  votingErrorText,
  webRpId,
} from '../src/lib/voting.js';
import { cfg, deployedConfig } from './helpers.js';

const ORIGIN = 'https://api.example.test';
const DEV: ApiTarget = { mode: 'dev', apiOrigin: null };
const HOSTED: ApiTarget = { mode: 'production', apiOrigin: ORIGIN };

describe('votingEnv', () => {
  it('uses the Vite proxy paths in dev', () => {
    const env = votingEnv(cfg, DEV);
    assert.equal(env.cfg, cfg);
    assert.equal(env.tierUrl('pine'), '/api/county/pine');
    assert.equal(env.tierUrl('aurora'), '/api/state/aurora');
    assert.equal(env.tierUrl('federal'), '/api/federal');
    assert.equal(env.headers, undefined);
    assert.equal(env.rng, undefined); // the crypto generator of @vs/crypto, never a seeded one
  });

  it('uses the API origin in production', () => {
    const env = votingEnv(cfg, HOSTED);
    assert.equal(env.tierUrl('pine'), `${ORIGIN}/api/county/pine`);
    assert.equal(env.tierUrl('borealis'), `${ORIGIN}/api/state/borealis`);
    assert.equal(env.tierUrl('federal'), `${ORIGIN}/api/federal`);
  });

  it('reaches no tier from a copy of the site served at another address', () => {
    const target = resolveApiTarget({
      dev: false,
      apiOrigin: ORIGIN,
      pageOrigin: 'https://abc123.votingsystem-61a.pages.dev',
      siteOrigin: cfg.web.production.origin,
    });
    const env = votingEnv(cfg, target);
    assert.throws(() => env.tierUrl('pine'), TierNotDeployedError);
    // With publicUrls (a build without an API origin), those are used.
    const deployed = deployedConfig();
    assert.equal(votingEnv(deployed, target).tierUrl('pine'), 'https://pine.tiers.example');
  });

  it('passes the given fetch through, else the global one', async () => {
    const calls: string[] = [];
    const fetchFn: FetchLike = async (url) => {
      calls.push(url);
      return new Response('{}');
    };
    const env = votingEnv(cfg, DEV, fetchFn);
    await env.fetch('/x', {});
    assert.deepEqual(calls, ['/x']);
    assert.equal(typeof votingEnv(cfg, DEV).fetch, 'function');
  });
});

describe('webRpId', () => {
  it('is the dev RP ID on the dev server and the production one in a build', () => {
    assert.equal(webRpId(cfg, DEV), cfg.web.dev.rpId);
    assert.equal(webRpId(cfg, HOSTED), cfg.web.production.rpId);
    assert.equal(webRpId(cfg, { mode: 'production', apiOrigin: null }), cfg.web.production.rpId);
  });
});

/** Every code a voting route answers (spec 4.5-4.9) and the client's own codes. */
const SERVER_CODES = [
  'rate_limited',
  'bad_request',
  'election_not_open_yet',
  'election_closed',
  'outside_window',
  'county_not_in_scope',
  'not_in_roster',
  'credential_not_active',
  'tc_mismatch',
  'assertion_invalid',
  'wrong_style',
  'ballot_encoding',
  'proof_invalid',
  'equivocation',
  'spoiled',
  'duplicate_tc',
  'out_of_order',
  'revote_limit',
  'already_cast',
  'not_found',
  'evidence_invalid',
  'not_verifiable',
  'not_registered',
  'no_alias',
  'voting_key_limit',
  'challenge_invalid',
  'unauthenticated',
  'session_expired',
  'registration_failed',
  'credential_exists',
  'roster_not_stored',
  'bad_tier_signature',
  'county_mismatch',
  'entry_invalid',
  'alias_conflict',
  'credential_conflict',
  'storage_full',
  'voting_key_not_ready',
  'network_error',
  'timeout',
  'bad_response',
  'client_error',
] as const;

describe('votingErrorText', () => {
  it('has plain words for every server code', () => {
    for (const code of SERVER_CODES) {
      const text = VOTING_MESSAGES[code];
      assert.ok(text !== undefined && text.length > 10, code);
      const status = code === 'rate_limited' ? 429 : 409;
      assert.equal(votingErrorText(new TierCallError('pine', 'http', status, code)), text, code);
    }
  });

  it('describes the client kinds and unknown codes by status', () => {
    assert.equal(
      votingErrorText(new TierCallError('pine', 'network', null, 'network_error')),
      VOTING_MESSAGES.network_error,
    );
    assert.equal(
      votingErrorText(new TierCallError('pine', 'timeout', null, 'timeout')),
      VOTING_MESSAGES.timeout,
    );
    assert.equal(
      votingErrorText(new TierCallError('pine', 'bad_response', 200, 'bad_response')),
      VOTING_MESSAGES.bad_response,
    );
    assert.match(votingErrorText(new TierCallError('pine', 'http', 502, 'http_502')), /HTTP 502/);
    assert.match(votingErrorText(new TierCallError('pine', 'http', 418, 'teapot')), /HTTP 418/);
    assert.equal(
      votingErrorText(new TierCallError('pine', 'http', 401, 'whatever')),
      VOTING_MESSAGES.unauthenticated,
    );
    assert.match(votingErrorText(new TierCallError('pine', 'http', 403, 'nope')), /refused/);
  });

  it('turns a retry-after into a wait', () => {
    assert.match(
      votingErrorText(new TierCallError('pine', 'http', 429, 'rate_limited', 90_000)),
      /wait 90 seconds/,
    );
    assert.match(
      votingErrorText(new TierCallError('pine', 'http', 429, 'rate_limited', 600_000)),
      /about 10 minutes/,
    );
  });

  it('explains every manifest refusal', () => {
    for (const reason of [
      'county_manifest_refused',
      'federal_manifest_refused',
      'manifest_differs',
      'not_open',
    ] as const) {
      const text = votingErrorText(new ManifestRefusedError(reason, 'detail'));
      assert.equal(text, MANIFEST_REFUSED_TEXT[reason]);
    }
  });

  it('never repeats a server body, and describeError delegates to it', () => {
    const err = new TierCallError('pine', 'http', 409, 'equivocation');
    assert.equal(describeError(err), VOTING_MESSAGES.equivocation);
    assert.equal(
      describeError(new ManifestRefusedError('manifest_differs', 'x')),
      MANIFEST_REFUSED_TEXT.manifest_differs,
    );
    assert.equal(votingErrorText(new AbortedError()), 'Cancelled.');
    assert.equal(votingErrorText(new Error('plain')), 'plain');
    assert.match(votingErrorText(42), /went wrong/);
  });

  it('recognises a NotAllowedError from the passkey prompt', () => {
    assert.equal(isPasskeyNotAllowed({ name: 'NotAllowedError' }), true);
    const wrapped = Object.assign(new Error('x'), { name: 'NotAllowedError', code: 'X' });
    assert.equal(isPasskeyNotAllowed(wrapped), true);
    assert.equal(isPasskeyNotAllowed(new Error('x')), false);
    assert.equal(isPasskeyNotAllowed(null), false);
  });
});

describe('tierLineLabels', () => {
  it('names the county, its state and federal', () => {
    assert.deepEqual(tierLineLabels(cfg, 'pine'), {
      county: 'County Vote (Pine County)',
      state: 'State Vote (State of Aurora)',
      federal: 'Federal Vote',
    });
    assert.deepEqual(tierLineLabels(cfg, 'harbor'), {
      county: 'County Vote (Harbor County)',
      state: 'State Vote (State of Borealis)',
      federal: 'Federal Vote',
    });
  });
});
