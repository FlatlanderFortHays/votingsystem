// Federal's election lifecycle routes (Phase 3 spec 9, 16.2; DESIGN 7, 8.2, 14): public reads, and
// admin-only create / start-ceremony / trustees / finalize / open / close with every error code in
// its check order. THREAT_MODEL S15: a trustee key without a valid proof of knowledge (missing,
// broken, identity key, proven for another election or trustee) or a duplicate key is refused at
// upload. R-1 style attribution: every action leaves an election_admin_actions row with the
// admin's principal id. The records verify as a chain under the configured federal key.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { generateTrusteeKey, proveKeyPossession, type TrusteeKeyPair } from '@vs/crypto/ballot';
import {
  manifestExpectations,
  verifyElectionRecordChain,
  verifySignedManifest,
} from '@vs/crypto/election';
import {
  ElectionDetailSchema,
  ElectionListSchema,
  listTiers,
  type ElectionDetail,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { startElectionsRig, type ElectionsRig } from './helpers/elections-rig.js';

const E = 'phase3-routes';
const OTHER = 'phase3-other';
const DAY = 86_400_000;

function errorOf(res: { json(): unknown }): { error: string; message?: string } {
  return res.json() as { error: string; message?: string };
}

describe(
  'federal election routes',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: ElectionsRig;
    let admin: { principalId: string; authorization: string };
    let keys: TrusteeKeyPair[];
    let trusteeIds: string[];

    before(async () => {
      rig = await startElectionsRig();
      admin = await rig.admin();
      trusteeIds = listTiers(rig.cfg).map((t) => t.id);
      keys = trusteeIds.map((id) => generateTrusteeKey(E, id));
    });
    after(async () => {
      await rig?.close();
    });

    const post = (url: string, body: unknown = {}, authorization = admin.authorization) =>
      rig.inject('POST', url, { authorization, body });
    const expectError = async (
      res: Promise<{ statusCode: number; json(): unknown }>,
      status: number,
      code: string,
    ): Promise<{ error: string; message?: string }> => {
      const r = await res;
      const body = errorOf(r);
      assert.equal(r.statusCode, status, JSON.stringify(body));
      assert.equal(body.error, code, JSON.stringify(body));
      return body;
    };
    const detailOf = (res: { statusCode: number; json(): unknown }, status: number) => {
      assert.equal(res.statusCode, status, JSON.stringify(res.json()));
      return ElectionDetailSchema.parse(res.json());
    };
    const upload = (key: TrusteePublicKeyWire, id = E) => post(`/elections/${id}/trustees`, key);
    const tick = (ms = 60_000): void => {
      rig.clock.ms += ms;
    };

    it('public reads: an empty list; unknown election 404; bad id 400', async () => {
      const list = await rig.inject('GET', '/elections');
      assert.equal(list.statusCode, 200);
      assert.deepEqual(ElectionListSchema.parse(list.json()), { tier: 'federal', elections: [] });
      await expectError(rig.inject('GET', `/elections/${E}`), 404, 'unknown_election');
      await expectError(rig.inject('GET', '/elections/Not_An_Id'), 400, 'bad_request');
    });

    it('admin routes check the session first: 401 without or with a garbage token, 403 for voters and registrars', async () => {
      const paths = [
        '/elections',
        `/elections/${E}/start-ceremony`,
        `/elections/${E}/trustees`,
        `/elections/${E}/finalize`,
        `/elections/${E}/open`,
        `/elections/${E}/close`,
        '/elections/BAD_ID/open', // auth before params
      ];
      const voter = `Bearer fake-voter-${randomUUID()}`;
      const registrar = `Bearer fake-registrar-${randomUUID()}`;
      for (const path of paths) {
        await expectError(rig.inject('POST', path, { body: {} }), 401, 'unauthenticated');
        await expectError(post(path, {}, 'Bearer garbage'), 401, 'unauthenticated');
        await expectError(post(path, { junk: true }, voter), 403, 'forbidden');
        await expectError(post(path, {}, registrar), 403, 'forbidden');
      }
      const { rows } = await rig.db.query('SELECT 1 FROM election_admin_actions');
      assert.equal(rows.length, 0);
    });

    it('POST /elections: 400 on a bad body; 201 DRAFT; 409 election_exists', async () => {
      await expectError(post('/elections', { electionId: 'Bad Id' }), 400, 'bad_request');
      await expectError(post('/elections', { electionId: E, extra: 1 }), 400, 'bad_request');
      await expectError(post('/elections', []), 400, 'bad_request');

      const d = detailOf(await post('/elections', { electionId: E }), 201);
      assert.equal(d.electionId, E);
      assert.equal(d.state, 'DRAFT');
      assert.equal(d.title, rig.cfg.demoElection.title);
      assert.equal(d.createdAt, new Date(rig.clock.ms).toISOString());
      assert.equal(d.manifest, null);
      assert.equal(d.manifestHash, null);
      assert.equal(d.records.length, 1);
      assert.deepEqual(
        d.trustees,
        trusteeIds.map((trusteeId) => ({ trusteeId, key: null, uploadedAt: null })),
      );
      await expectError(post('/elections', { electionId: E }), 409, 'election_exists');

      // Default id: the config's demo election.
      tick();
      const demo = detailOf(await post('/elections', {}), 201);
      assert.equal(demo.electionId, rig.cfg.demoElection.electionId);
      tick();
      detailOf(await post('/elections', { electionId: OTHER }), 201);

      const got = detailOf(await rig.inject('GET', `/elections/${E}`), 200);
      assert.deepEqual(got, d);
    });

    it('GET /elections: newest createdAt first', async () => {
      const list = ElectionListSchema.parse((await rig.inject('GET', '/elections')).json());
      assert.deepEqual(
        list.elections.map((e) => [e.electionId, e.state, e.manifestHash]),
        [
          [OTHER, 'DRAFT', null],
          [rig.cfg.demoElection.electionId, 'DRAFT', null],
          [E, 'DRAFT', null],
        ],
      );
    });

    it('POST /elections/:id/start-ceremony: 400; 404; 200 KEY_CEREMONY; 409 invalid_state', async () => {
      await expectError(post('/elections/Bad_Id/start-ceremony'), 400, 'bad_request');
      await expectError(post(`/elections/${E}/start-ceremony`, { x: 1 }), 400, 'bad_request');
      await expectError(post('/elections/nope/start-ceremony'), 404, 'unknown_election');
      tick();
      const d = detailOf(await post(`/elections/${E}/start-ceremony`), 200);
      assert.equal(d.state, 'KEY_CEREMONY');
      assert.equal(d.records.length, 2);
      await expectError(post(`/elections/${E}/start-ceremony`), 409, 'invalid_state');
    });

    it('S15: trustee keys without a valid proof of knowledge are refused (400)', async () => {
      const good = keys[0]!.json;
      // A missing pok is a schema error.
      const { pok: _pok, ...noPok } = good;
      await expectError(upload(noPok as TrusteePublicKeyWire), 400, 'bad_request');
      // A broken proof (z from another trustee's proof).
      await expectError(
        upload({ ...good, pok: { a: good.pok.a, z: keys[1]!.json.pok.z } }),
        400,
        'invalid_trustee_key',
      );
      // The identity point, whatever proof comes with it.
      await expectError(upload({ ...good, publicKey: 'A'.repeat(43) }), 400, 'invalid_trustee_key');
      // A key proven for another election.
      await expectError(
        upload(generateTrusteeKey(OTHER, 'federal').json),
        400,
        'invalid_trustee_key',
      );
      // A key proven for another trustee id, uploaded under this one.
      await expectError(
        upload({ ...keys[1]!.json, trusteeId: 'federal' }),
        400,
        'invalid_trustee_key',
      );
      // A rogue key K' with someone else's proof.
      await expectError(
        upload({ ...good, publicKey: keys[1]!.json.publicKey }),
        400,
        'invalid_trustee_key',
      );
      const { rows } = await rig.db.query('SELECT 1 FROM election_trustee_keys');
      assert.equal(rows.length, 0);
    });

    it('trustee upload errors come in check order', async () => {
      const good = keys[0]!.json;
      // 404 comes before unknown_trustee and invalid_trustee_key.
      await expectError(
        upload({ ...good, trusteeId: 'atlantis' }, 'nope'),
        404,
        'unknown_election',
      );
      // unknown_trustee comes before invalid_trustee_key.
      await expectError(upload({ ...good, trusteeId: 'atlantis' }), 400, 'unknown_trustee');
      // invalid_trustee_key comes before invalid_state (OTHER is DRAFT).
      await expectError(upload(good, OTHER), 400, 'invalid_trustee_key');
      await expectError(
        upload(generateTrusteeKey(OTHER, 'federal').json, OTHER),
        409,
        'invalid_state',
      );
    });

    it('five keys upload; finalize names the missing sixth; a second key for a trustee or a duplicate key is refused', async () => {
      for (const k of keys.slice(0, 5)) {
        tick(1000);
        const d = detailOf(await upload(k.json), 201);
        const slot = d.trustees.find((t) => t.trusteeId === k.trusteeId);
        assert.deepEqual(slot, {
          trusteeId: k.trusteeId,
          key: k.json,
          uploadedAt: new Date(rig.clock.ms).toISOString(),
        });
      }
      const missing = keys[5]!.trusteeId;
      const body = await expectError(
        post(`/elections/${E}/finalize`, {
          opensAt: new Date(rig.clock.ms).toISOString(),
          closesAt: new Date(rig.clock.ms + DAY).toISOString(),
        }),
        409,
        'trustees_missing',
      );
      assert.equal(body.message, `missing trustee keys: ${missing}`);

      // The same trustee again, even with a fresh valid key.
      await expectError(upload(generateTrusteeKey(E, 'federal').json), 409, 'trustee_exists');
      await expectError(upload(keys[0]!.json), 409, 'trustee_exists');
      // The sixth trustee proving possession of the first trustee's key (same secret).
      const dup = {
        trusteeId: missing,
        publicKey: keys[0]!.json.publicKey,
        pok: proveKeyPossession(E, missing, keys[0]!.secret),
      };
      await expectError(upload(dup), 409, 'duplicate_key');

      // open before finalize
      await expectError(post(`/elections/${E}/open`), 409, 'manifest_missing');
      tick(1000);
      const d = detailOf(await upload(keys[5]!.json), 201);
      assert.ok(d.trustees.every((t) => t.key !== null));
    });

    it('finalize: errors in check order', async () => {
      const now = (): number => rig.clock.ms;
      const iso = (ms: number): string => new Date(ms).toISOString();
      await expectError(
        post(`/elections/${E}/finalize`, { opensAt: iso(now() + DAY), closesAt: iso(now()) }),
        400,
        'bad_request',
      );
      await expectError(
        post(`/elections/${E}/finalize`, { opensAt: iso(now()) }),
        400,
        'bad_request',
      );
      await expectError(
        post('/elections/nope/finalize', { opensAt: iso(now()), closesAt: iso(now() + DAY) }),
        404,
        'unknown_election',
      );
      await expectError(
        post(`/elections/${OTHER}/finalize`, { opensAt: iso(now()), closesAt: iso(now() + DAY) }),
        409,
        'invalid_state',
      );
      await expectError(
        post(`/elections/${E}/finalize`, { opensAt: iso(now() - 2 * DAY), closesAt: iso(now()) }),
        400,
        'bad_window',
      );
    });

    it('two concurrent finalizes: one 201 with a verifiable manifest, one 409 manifest_exists', async () => {
      tick();
      const window = {
        opensAt: new Date(rig.clock.ms).toISOString(),
        closesAt: new Date(rig.clock.ms + DAY).toISOString(),
      };
      const [a, b] = await Promise.all([
        post(`/elections/${E}/finalize`, window),
        post(`/elections/${E}/finalize`, window),
      ]);
      const statuses = [a.statusCode, b.statusCode].sort();
      assert.deepEqual(statuses, [201, 409]);
      const ok = a.statusCode === 201 ? a : b;
      const bad = a.statusCode === 201 ? b : a;
      assert.equal(errorOf(bad).error, 'manifest_exists');

      const d = detailOf(ok, 201);
      assert.equal(d.state, 'KEY_CEREMONY');
      assert.ok(d.manifest);
      const check = verifySignedManifest(d.manifest, manifestExpectations(rig.cfg, E));
      assert.ok(check.ok, JSON.stringify(check));
      assert.equal(check.manifestHash, d.manifestHash);
      assert.equal(d.manifest.manifest.opensAt, window.opensAt);
      assert.deepEqual(
        d.manifest.manifest.trustees,
        keys.map((k) => k.json),
      );

      // Nothing changes after finalize.
      await expectError(upload(generateTrusteeKey(E, 'federal').json), 409, 'manifest_finalized');
      await expectError(post(`/elections/${E}/finalize`, window), 409, 'manifest_exists');
    });

    it('open: 400; 404; 200 OPEN; 409 invalid_state', async () => {
      await expectError(post(`/elections/${E}/open`, { now: true }), 400, 'bad_request');
      await expectError(post('/elections/nope/open'), 404, 'unknown_election');
      await expectError(post(`/elections/${OTHER}/open`), 409, 'invalid_state');
      tick();
      const d = detailOf(await post(`/elections/${E}/open`), 200);
      assert.equal(d.state, 'OPEN');
      assert.equal(d.records.at(-1)?.record.manifestHash, d.manifestHash);
      await expectError(post(`/elections/${E}/open`), 409, 'invalid_state');
    });

    it('close: 400 without confirm; 404; 200 CLOSED; 409 invalid_state', async () => {
      await expectError(post(`/elections/${E}/close`, {}), 400, 'bad_request');
      await expectError(post(`/elections/${E}/close`, { confirm: false }), 400, 'bad_request');
      await expectError(post('/elections/nope/close', { confirm: true }), 404, 'unknown_election');
      await expectError(post(`/elections/${OTHER}/close`, { confirm: true }), 409, 'invalid_state');
      tick();
      const d = detailOf(await post(`/elections/${E}/close`, { confirm: true }), 200);
      assert.equal(d.state, 'CLOSED');
      await expectError(post(`/elections/${E}/close`, { confirm: true }), 409, 'invalid_state');
      await expectError(post(`/elections/${E}/start-ceremony`), 409, 'invalid_state');
    });

    it('the records verify as one chain under the configured federal key', async () => {
      const d: ElectionDetail = ElectionDetailSchema.parse(
        (await rig.inject('GET', `/elections/${E}`)).json(),
      );
      const chain = verifyElectionRecordChain(d.records, {
        federalPublicKey: rig.cfg.federal.publicKey!,
        electionId: E,
        manifestHash: d.manifestHash,
      });
      assert.ok(chain.ok, JSON.stringify(chain));
      assert.deepEqual(
        d.records.map((r) => [r.record.seq, r.record.from, r.record.to]),
        [
          [1, null, 'DRAFT'],
          [2, 'DRAFT', 'KEY_CEREMONY'],
          [3, 'KEY_CEREMONY', 'OPEN'],
          [4, 'OPEN', 'CLOSED'],
        ],
      );
      assert.equal(chain.head?.state, 'CLOSED');
      // Another tier's key does not verify them.
      const wrong = verifyElectionRecordChain(d.records, {
        federalPublicKey: rig.identities.get('aurora')!.publicKeyB64u,
        electionId: E,
        manifestHash: d.manifestHash,
      });
      assert.equal(wrong.ok ? null : wrong.reason, 'bad_signature');
    });

    it('federal board: DRAFT, KEY_CEREMONY, manifest, OPEN, CLOSED, each entry carrying the signed record', async () => {
      const d = ElectionDetailSchema.parse((await rig.inject('GET', `/elections/${E}`)).json());
      const entries = await rig.ctx.board.list(rig.pool, 0, 1000);
      const mine = entries.filter((e) => {
        const body = e.body as { electionId?: string; manifest?: { electionId: string } };
        return body.electionId === E || body.manifest?.electionId === E;
      });
      assert.deepEqual(
        mine.map((e) => [e.entryType, (e.body as { to?: string }).to ?? null]),
        [
          ['state_change', 'DRAFT'],
          ['state_change', 'KEY_CEREMONY'],
          ['manifest', null],
          ['state_change', 'OPEN'],
          ['state_change', 'CLOSED'],
        ],
      );
      const changes = mine.filter((e) => e.entryType === 'state_change');
      assert.deepEqual(
        changes.map((e) => (e.body as { federal: unknown }).federal),
        d.records,
      );
      assert.deepEqual(mine.find((e) => e.entryType === 'manifest')?.body, d.manifest);
      // Trustee keys are not board entries: they are published in the manifest.
      assert.equal(entries.length, 5 + 2); // E's five, plus OTHER's and the demo election's DRAFT
      assert.ok((await rig.ctx.board.verifyChain(rig.pool)).ok);
    });

    it('election_admin_actions: every action, attributed to the admin principal', async () => {
      const { rows } = await rig.db.query<{
        action: string;
        principal_id: string;
        detail: Record<string, unknown>;
      }>(
        'SELECT action, principal_id, detail FROM election_admin_actions WHERE election_id = $1 ORDER BY id',
        [E],
      );
      assert.deepEqual(
        rows.map((r) => r.action),
        [
          'create',
          'start_ceremony',
          ...Array<string>(6).fill('trustee_key'),
          'finalize',
          'open',
          'close',
        ],
      );
      assert.ok(rows.every((r) => r.principal_id === admin.principalId));
      assert.deepEqual(rows[1]?.detail, { seq: 2 });
      assert.deepEqual(rows[2]?.detail, {
        trusteeId: keys[0]!.trusteeId,
        publicKey: keys[0]!.json.publicKey,
      });
      assert.deepEqual(Object.keys(rows[8]!.detail).sort(), [
        'closesAt',
        'manifestHash',
        'opensAt',
      ]);
      assert.deepEqual(rows[10]?.detail, { seq: 4 });
    });

    it('the admin log line carries principalId and never a token', async () => {
      const lines = rig.logs.filter((l) => l.message === 'election admin action');
      assert.equal(lines.length, 11 + 2); // E's eleven + create of the demo and OTHER
      for (const l of lines) {
        assert.equal(l.level, 'info');
        assert.equal(l.data?.['principalId'], admin.principalId);
        assert.equal(typeof l.data?.['action'], 'string');
      }
      const all = JSON.stringify(rig.logs);
      assert.ok(!all.includes('fake-admin'), 'no bearer token in any log line');
      assert.ok(!all.includes('Bearer'));
    });

    it('an election_state that disagrees with the signed chain is never acted on (500, nothing signed)', async () => {
      // E is CLOSED (record 4). A bug or an app-role write sets the mutable cache back to OPEN: a
      // close must not pass requireState(OPEN) and sign record 5 (CLOSED -> TALLYING, read off
      // record 4) as if it were a close the admin asked for.
      const count = async (): Promise<number | undefined> =>
        (
          await rig.db.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM election_records WHERE election_id = $1',
            [E],
          )
        ).rows[0]?.n;
      const before = await count();
      await rig.db.query("UPDATE election_state SET state = 'OPEN' WHERE election_id = $1", [E]);
      try {
        tick();
        await expectError(post(`/elections/${E}/close`, { confirm: true }), 500, 'internal');
        await expectError(rig.inject('GET', `/elections/${E}`), 500, 'internal');
        assert.equal(await count(), before, 'no record was signed');
        // The public list reports the state of the last signed record, not the cache.
        const list = ElectionListSchema.parse((await rig.inject('GET', '/elections')).json());
        assert.equal(list.elections.find((e) => e.electionId === E)?.state, 'CLOSED');
      } finally {
        await rig.db.query("UPDATE election_state SET state = 'CLOSED' WHERE election_id = $1", [
          E,
        ]);
      }
    });
  },
);

describe(
  'federal election routes: incomplete config',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: ElectionsRig;
    before(async () => {
      rig = await startElectionsRig({ withoutKey: ['harbor'] });
    });
    after(async () => {
      await rig?.close();
    });

    it('finalize answers 409 config_incomplete when a tier key is missing from config', async () => {
      const { authorization } = await rig.admin();
      const post = (url: string, body: unknown = {}) =>
        rig.inject('POST', url, { authorization, body });
      assert.equal((await post('/elections', { electionId: E })).statusCode, 201);
      assert.equal((await post(`/elections/${E}/start-ceremony`)).statusCode, 200);
      for (const t of listTiers(rig.cfg)) {
        const res = await post(`/elections/${E}/trustees`, generateTrusteeKey(E, t.id).json);
        assert.equal(res.statusCode, 201);
      }
      const res = await post(`/elections/${E}/finalize`, {
        opensAt: new Date(rig.clock.ms).toISOString(),
        closesAt: new Date(rig.clock.ms + DAY).toISOString(),
      });
      assert.equal(res.statusCode, 409);
      assert.equal(errorOf(res).error, 'config_incomplete');
      const { rows } = await rig.db.query('SELECT 1 FROM election_manifests');
      assert.equal(rows.length, 0);
    });
  },
);
