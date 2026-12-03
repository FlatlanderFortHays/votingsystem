// Request and application logs never carry an alias, a voting-key credential id or public key, or
// a tracking code (DESIGN 10.1 item 4; spec 4.13). A pine app logging at trace level, with its
// extension log captured too, runs alias issuance, a voting key (with a failed push), a cast and its
// replay, an equivocation, a spoil, Check my vote, a roster page, a mismatch report and a 500 whose
// database error quotes the alias; then every captured line is searched.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bytesToB64u, randomBytes } from '@vs/crypto/ledger';
import type { Pool } from '@vs/server-core';
import { signConfirmation } from '@vs/server-core/voting';
import { RosterPageSchema, SignedConfirmationSchema } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import {
  createVotingKey,
  ELECTION,
  expectError,
  expectOk,
  get,
  makeCast,
  makeSpoil,
  myBallot,
  newVoter,
  post,
  startVotingTiers,
  type ElectionSim,
  type VotingTiers,
} from './helpers/voting.js';

describe('voting logs', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: VotingTiers;
  let sim: ElectionSim;
  const captured: string[] = [];
  let failNext: Error | null = null;

  before(async () => {
    h = await startVotingTiers({
      pineLogger: { level: 'trace', stream: { write: (chunk: string) => captured.push(chunk) } },
      wrapPinePool: (pool: Pool): Pool =>
        new Proxy(pool, {
          get(target, prop) {
            if (prop === 'connect') {
              return async () => {
                const e = failNext;
                failNext = null;
                if (e !== null) throw e;
                return target.connect();
              };
            }
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === 'function'
              ? (value as (...a: unknown[]) => unknown).bind(target)
              : value;
          },
        }),
    });
    sim = h.newSim().advanceTo('OPEN');
    await h.syncAll();
  });
  after(async () => {
    await h?.close();
  });

  it('no captured line names an alias, a voting key or a tracking code', async () => {
    const voter = await newVoter(h);
    const { alias } = await myBallot(h, voter);
    await h.stopFederal();
    const key = await createVotingKey(h, voter);
    expectError(key.res, 503, 'roster_not_stored');
    await h.startFederal();
    for (const ext of h.pine.extensions) await ext.runOnce?.();
    const page = RosterPageSchema.parse(
      expectOk(
        await get(h.pine.app, `/roster?election=${ELECTION}&county=pine&after=${'-'.repeat(21)}A`),
      ),
    );
    const publicKey = page.aliases.find((a) => a.alias === alias)?.keys[0]?.publicKey;
    assert.ok(publicKey);

    const req = makeCast(sim, voter, { alias, seq: 1, credentialId: key.credentialId });
    const signed = SignedConfirmationSchema.parse(
      expectOk(await post(h.pine.app, '/ballots', req)),
    );
    expectOk(await post(h.pine.app, '/ballots', req)); // replay
    const equivocal = makeCast(sim, voter, { alias, seq: 1, credentialId: key.credentialId });
    expectError(await post(h.pine.app, '/ballots', equivocal), 409, 'equivocation');
    const audited = makeCast(sim, voter, { alias, seq: 2, credentialId: key.credentialId });
    const spoiledTc = audited.tc;
    expectOk(await post(h.pine.app, '/ballots/spoiled', makeSpoil(voter, audited)));
    expectOk(await get(h.pine.app, `/ballots/${req.tc}`));
    expectOk(await get(h.pine.app, `/ballots/${spoiledTc}`));
    const forged = signConfirmation(h.identities.get('aurora')!, {
      ...signed.confirmation,
      tier: 'aurora',
      tc: bytesToB64u(randomBytes(32)),
    });
    expectOk(
      await post(h.pine.app, '/alerts/mismatch', {
        claim: { electionId: ELECTION, countyId: 'pine', alias, seq: 1, tc: req.tc },
        reported: forged,
      }),
    );
    // A database failure whose message and detail quote the alias and the tc.
    const revote = makeCast(sim, voter, { alias, seq: 2, credentialId: key.credentialId });
    failNext = Object.assign(new Error(`duplicate key alias=${alias} tc=${revote.tc}`), {
      code: '23505',
      detail: `Key (alias)=(${alias}) already exists; tc ${revote.tc}`,
    });
    expectError(await post(h.pine.app, '/ballots', revote), 500, 'internal');

    const text = captured.join('') + JSON.stringify(h.pine.logs);
    assert.ok(
      captured.some((l) => l.includes('"statusCode":500')),
      'the 500 was logged',
    );
    assert.ok(
      captured.some((l) => l.includes('incoming request')),
      'request lines were logged',
    );
    assert.ok(text.includes('voting: 23505'), 'the scrubbed error is logged');
    assert.ok(text.includes('/ballots/:redacted'), 'a tc in the path is redacted');
    assert.ok(text.includes('/roster?…'), 'the query string is left out');
    for (const [what, secret] of [
      ['alias', alias],
      ['credential id', key.credentialId],
      ['public key', publicKey],
      ['tc', req.tc],
      ['spoiled tc', spoiledTc],
      ['equivocal tc', equivocal.tc],
      ['re-vote tc', revote.tc],
    ] as const) {
      assert.equal(text.includes(secret), false, `a log line contains the ${what}`);
    }
  });
});
