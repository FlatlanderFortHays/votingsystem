// Federal's election lifecycle routes (Phase 3 spec 9, 16.2; DESIGN 7, 8.2, 14): public reads, and
// admin-only create / start-ceremony / trustees / finalize / open / close with every error code in
// its check order. THREAT_MODEL S15: a trustee key without a valid proof of knowledge (missing,
// broken, identity key, proven for another election or trustee) or a duplicate key is refused at
// upload. R-1 style attribution: every action leaves an election_admin_actions row with the
// admin's principal id. The records verify as a chain under the configured federal key.
// Phase 4a: POST /elections requires an electionId and takes includeOptional (the ballot template's
// optional options this election includes; stored in 0303, echoed in template order, built into
// the manifest at finalize); trustees are config.trustees, not the tiers (a four-trustee config
// refuses a tier id and finalizes with exactly its four).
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
  listTrustees,
  matchTemplateContests,
  type ElectionDetail,
  type JurisdictionsConfig,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { startElectionsRig, type ElectionsRig } from './helpers/elections-rig.js';

const E = 'phase3-routes';
const OTHER = 'phase3-other';
const VALE = 'phase4-vale';
const VALE_REF = { contestId: 'president', optionId: 'vale' };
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
      trusteeIds = listTrustees(rig.cfg).map((t) => t.id);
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
      // No default election id since 4a: the id is required.
      await expectError(post('/elections', {}), 400, 'bad_request');
      await expectError(post('/elections', { includeOptional: [VALE_REF] }), 400, 'bad_request');

      const d = detailOf(await post('/elections', { electionId: E }), 201);
      assert.equal(d.electionId, E);
      assert.equal(d.state, 'DRAFT');
      assert.equal(d.title, rig.cfg.ballotTemplate.title);
      assert.deepEqual(d.includeOptional, []);
      assert.equal(d.createdAt, new Date(rig.clock.ms).toISOString());
      assert.equal(d.manifest, null);
      assert.equal(d.manifestHash, null);
      assert.equal(d.records.length, 1);
      assert.deepEqual(
        d.trustees,
        trusteeIds.map((trusteeId) => ({ trusteeId, key: null, uploadedAt: null })),
      );
      await expectError(post('/elections', { electionId: E }), 409, 'election_exists');

      // includeOptional is stored and echoed.
      tick();
      const vale = detailOf(
        await post('/elections', { electionId: VALE, includeOptional: [VALE_REF] }),
        201,
      );
      assert.equal(vale.electionId, VALE);
      assert.deepEqual(vale.includeOptional, [VALE_REF]);
      assert.deepEqual(
        ElectionDetailSchema.parse((await rig.inject('GET', `/elections/${VALE}`)).json())
          .includeOptional,
        [VALE_REF],
      );
      tick();
      detailOf(await post('/elections', { electionId: OTHER }), 201);

      const got = detailOf(await rig.inject('GET', `/elections/${E}`), 200);
      assert.deepEqual(got, d);
    });

    it('POST /elections: includeOptional refs the template cannot include are refused (400), nothing written', async () => {
      const count = async (): Promise<number | undefined> =>
        (
          await rig.db.query<{ n: number }>(
            `SELECT (SELECT count(*) FROM election_state)::int
                  + (SELECT count(*) FROM election_ballot_options)::int
                  + (SELECT count(*) FROM election_admin_actions)::int AS n`,
          )
        ).rows[0]?.n;
      const before = await count();
      const id = 'phase4-refused';
      for (const [ref, needle] of [
        [{ contestId: 'senate', optionId: 'vale' }, 'unknown contest'],
        [{ contestId: 'president', optionId: 'mallory' }, 'unknown option'],
        [{ contestId: 'president', optionId: 'rivers' }, 'is not optional'],
        [{ contestId: 'governor-aurora', optionId: 'vale' }, 'unknown option'],
      ] as const) {
        const body = await expectError(
          post('/elections', { electionId: id, includeOptional: [ref] }),
          400,
          'unknown_optional_option',
        );
        assert.ok(body.message?.includes(needle), JSON.stringify(body));
      }
      // Duplicates and malformed refs fail the schema.
      for (const includeOptional of [
        [VALE_REF, VALE_REF],
        [{ contestId: 'president' }],
        [{ ...VALE_REF, extra: true }],
        [{ contestId: 'President', optionId: 'vale' }],
        'president/vale',
      ]) {
        await expectError(
          post('/elections', { electionId: id, includeOptional }),
          400,
          'bad_request',
        );
      }
      assert.equal(await count(), before);
      await expectError(rig.inject('GET', `/elections/${id}`), 404, 'unknown_election');
    });

    it('GET /elections: newest createdAt first', async () => {
      const list = ElectionListSchema.parse((await rig.inject('GET', '/elections')).json());
      assert.deepEqual(
        list.elections.map((e) => [e.electionId, e.state, e.manifestHash]),
        [
          [OTHER, 'DRAFT', null],
          [VALE, 'DRAFT', null],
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
      const unknown = await expectError(
        upload({ ...good, trusteeId: 'atlantis' }),
        400,
        'unknown_trustee',
      );
      assert.equal(unknown.message, 'atlantis is not a configured trustee');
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
      assert.equal(entries.length, 5 + 2); // E's five, plus OTHER's and VALE's DRAFT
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
      // Phase 5a: the create row also names the election (public data) and counts its labels.
      assert.deepEqual(rows[0]?.detail, {
        includeOptional: '',
        title: rig.cfg.ballotTemplate.title,
        labels: rig.cfg.ballotTemplate.contests.reduce(
          (n, c) => n + c.options.filter((o) => o.optional !== true).length,
          0,
        ),
      });
      assert.deepEqual(rows[1]?.detail, { seq: 2 });
      assert.deepEqual(rows[2]?.detail, {
        trusteeId: keys[0]!.trusteeId,
        publicKey: keys[0]!.json.publicKey,
      });
      assert.deepEqual(Object.keys(rows[8]!.detail).sort(), [
        'closesAt',
        'manifestHash',
        'opensAt',
        'year',
      ]);
      assert.deepEqual(rows[10]?.detail, { seq: 4 });
      const vale = await rig.db.query<{ detail: unknown }>(
        "SELECT detail FROM election_admin_actions WHERE election_id = $1 AND action = 'create'",
        [VALE],
      );
      assert.deepEqual(vale.rows[0]?.detail, {
        includeOptional: 'president/vale',
        title: rig.cfg.ballotTemplate.title,
        labels: rig.cfg.ballotTemplate.contests.reduce(
          (n, c) => n + c.options.filter((o) => o.optional !== true).length,
          1, // vale
        ),
      });
    });

    it('the admin log line carries principalId and never a token', async () => {
      const lines = rig.logs.filter((l) => l.message === 'election admin action');
      assert.equal(lines.length, 11 + 2); // E's eleven + create of VALE and OTHER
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
      for (const t of listTrustees(rig.cfg)) {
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

/** A finished key ceremony for `electionId`: start, one key per configured trustee, finalize. */
async function ceremony(
  rig: ElectionsRig,
  authorization: string,
  electionId: string,
): Promise<ElectionDetail> {
  const post = (url: string, body: unknown = {}) =>
    rig.inject('POST', url, { authorization, body });
  const started = await post(`/elections/${electionId}/start-ceremony`);
  assert.equal(started.statusCode, 200, started.body);
  for (const t of listTrustees(rig.cfg)) {
    const res = await post(
      `/elections/${electionId}/trustees`,
      generateTrusteeKey(electionId, t.id).json,
    );
    assert.equal(res.statusCode, 201, res.body);
  }
  const res = await post(`/elections/${electionId}/finalize`, {
    opensAt: new Date(rig.clock.ms).toISOString(),
    closesAt: new Date(rig.clock.ms + DAY).toISOString(),
  });
  assert.equal(res.statusCode, 201, res.body);
  return ElectionDetailSchema.parse(res.json());
}

describe(
  'federal election routes: optional ballot options',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    // The fixture plus a second optional option, in another contest, so template order shows.
    const NORTH_REF = { contestId: 'governor-aurora', optionId: 'north' };
    const configure = (cfg: JurisdictionsConfig): JurisdictionsConfig => {
      const governor = cfg.ballotTemplate.contests.find((c) => c.contestId === 'governor-aurora');
      if (governor === undefined) throw new Error('fixture has no governor-aurora contest');
      governor.options.splice(1, 0, { optionId: 'north', label: 'Noel North', optional: true });
      return cfg;
    };
    let rig: ElectionsRig;
    let authorization: string;
    before(async () => {
      rig = await startElectionsRig({ configure });
      ({ authorization } = await rig.admin());
    });
    after(async () => {
      await rig?.close();
    });
    const post = (url: string, body: unknown = {}) =>
      rig.inject('POST', url, { authorization, body });
    const options = (d: ElectionDetail, contestId: string): string[] =>
      d
        .manifest!.manifest.contests.find((c) => c.contestId === contestId)!
        .options.map((o) => o.optionId);

    it('refs are echoed in template order, and finalize builds them into the manifest', async () => {
      const id = 'phase4-both';
      const created = await post('/elections', {
        electionId: id,
        includeOptional: [NORTH_REF, VALE_REF], // template order is president first
      });
      assert.equal(created.statusCode, 201, created.body);
      assert.deepEqual(ElectionDetailSchema.parse(created.json()).includeOptional, [
        VALE_REF,
        NORTH_REF,
      ]);
      const d = await ceremony(rig, authorization, id);
      assert.deepEqual(d.includeOptional, [VALE_REF, NORTH_REF]);
      assert.deepEqual(options(d, 'president'), ['rivers', 'summit', 'meadow', 'skip', 'vale']);
      assert.deepEqual(options(d, 'governor-aurora'), ['frost', 'north', 'glacier', 'skip']);
      for (const c of d.manifest!.manifest.contests) {
        for (const o of c.options) assert.deepEqual(Object.keys(o).sort(), ['label', 'optionId']);
      }
      const check = verifySignedManifest(d.manifest, manifestExpectations(rig.cfg, id));
      assert.ok(check.ok, JSON.stringify(check));
      assert.deepEqual(
        matchTemplateContests(rig.cfg.ballotTemplate.contests, check.manifest.contests),
        {
          ok: true,
          includeOptional: [VALE_REF, NORTH_REF],
        },
      );
    });

    it('one optional option in, the other out', async () => {
      const id = 'phase4-vale-only';
      const created = await post('/elections', { electionId: id, includeOptional: [VALE_REF] });
      assert.equal(created.statusCode, 201, created.body);
      const d = await ceremony(rig, authorization, id);
      assert.deepEqual(options(d, 'president'), ['rivers', 'summit', 'meadow', 'skip', 'vale']);
      assert.deepEqual(options(d, 'governor-aurora'), ['frost', 'glacier', 'skip']);
      const check = verifySignedManifest(d.manifest, manifestExpectations(rig.cfg, id));
      assert.ok(check.ok, JSON.stringify(check));
    });

    it('without includeOptional: no optional option on the ballot', async () => {
      const id = 'phase4-none';
      const created = await post('/elections', { electionId: id });
      assert.equal(created.statusCode, 201, created.body);
      assert.deepEqual(ElectionDetailSchema.parse(created.json()).includeOptional, []);
      const d = await ceremony(rig, authorization, id);
      assert.deepEqual(options(d, 'president'), ['rivers', 'summit', 'meadow', 'skip']);
      assert.deepEqual(options(d, 'governor-aurora'), ['frost', 'glacier', 'skip']);
      const check = verifySignedManifest(d.manifest, manifestExpectations(rig.cfg, id));
      assert.ok(check.ok, JSON.stringify(check));
      const { rows } = await rig.db.query<{ include_optional: unknown }>(
        'SELECT include_optional FROM election_ballot_options WHERE election_id = $1',
        [id],
      );
      assert.deepEqual(rows[0]?.include_optional, []);
    });

    it('an election with no 0303 row reports [] and finalizes without optional options', async () => {
      const id = 'phase4-pre-0303';
      assert.equal(
        (await post('/elections', { electionId: id, includeOptional: [VALE_REF] })).statusCode,
        201,
      );
      // As if created before 0303 (and so before 0304): the superuser removes the rows past the
      // append-only triggers.
      await rig.db.query('SET session_replication_role = replica');
      try {
        await rig.db.query('DELETE FROM election_ballot_options WHERE election_id = $1', [id]);
        await rig.db.query('DELETE FROM election_ballot_labels WHERE election_id = $1', [id]);
      } finally {
        await rig.db.query('RESET session_replication_role');
      }
      const got = ElectionDetailSchema.parse((await rig.inject('GET', `/elections/${id}`)).json());
      assert.deepEqual(got.includeOptional, []);
      const d = await ceremony(rig, authorization, id);
      assert.deepEqual(options(d, 'president'), ['rivers', 'summit', 'meadow', 'skip']);
    });

    it('finalize refuses a stored choice the template does not allow (409, nothing signed)', async () => {
      const id = 'phase4-bad-row';
      assert.equal((await post('/elections', { electionId: id })).statusCode, 201);
      await rig.db.query('SET session_replication_role = replica');
      try {
        await rig.db.query('DELETE FROM election_ballot_options WHERE election_id = $1', [id]);
        await rig.db.query(
          `INSERT INTO election_ballot_options (election_id, include_optional, created_at)
           VALUES ($1, $2::jsonb, now())`,
          [id, JSON.stringify([{ contestId: 'president', optionId: 'rivers' }])],
        );
      } finally {
        await rig.db.query('RESET session_replication_role');
      }
      assert.equal((await post(`/elections/${id}/start-ceremony`)).statusCode, 200);
      for (const t of listTrustees(rig.cfg)) {
        const res = await post(`/elections/${id}/trustees`, generateTrusteeKey(id, t.id).json);
        assert.equal(res.statusCode, 201, res.body);
      }
      const res = await post(`/elections/${id}/finalize`, {
        opensAt: new Date(rig.clock.ms).toISOString(),
        closesAt: new Date(rig.clock.ms + DAY).toISOString(),
      });
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(errorOf(res).error, 'unknown_optional_option');
      const { rows } = await rig.db.query(
        'SELECT 1 FROM election_manifests WHERE election_id = $1',
        [id],
      );
      assert.equal(rows.length, 0);
    });
  },
);

describe(
  'federal election routes: trustees are config.trustees',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    // The default config's four trustees (DESIGN 8.2) on the six-tier fixture.
    const FOUR = ['federal', 'team-a-observer', 'team-b-observer', 'auditor'];
    const NAMES = [
      'Federal election office',
      'Team A observer',
      'Team B observer',
      'Independent auditor',
    ];
    const configure = (cfg: JurisdictionsConfig): JurisdictionsConfig => ({
      ...cfg,
      trustees: FOUR.map((id, i) => ({ id, name: NAMES[i]! })),
    });
    const ID = 'phase4-four';
    let rig: ElectionsRig;
    let authorization: string;
    before(async () => {
      rig = await startElectionsRig({ configure });
      ({ authorization } = await rig.admin());
    });
    after(async () => {
      await rig?.close();
    });
    const post = (url: string, body: unknown = {}) =>
      rig.inject('POST', url, { authorization, body });
    const keys = FOUR.map((id) => generateTrusteeKey(ID, id));

    it('slots, uploads and finalize use exactly the four configured trustees', async () => {
      assert.deepEqual(
        listTrustees(rig.cfg).map((t) => t.id),
        FOUR,
      );
      const created = await post('/elections', { electionId: ID });
      assert.equal(created.statusCode, 201, created.body);
      assert.deepEqual(
        ElectionDetailSchema.parse(created.json()).trustees,
        FOUR.map((trusteeId) => ({ trusteeId, key: null, uploadedAt: null })),
      );
      assert.equal((await post(`/elections/${ID}/start-ceremony`)).statusCode, 200);

      // A tier id that is not a configured trustee, and a stranger, each with a valid PoK.
      for (const id of ['aurora', 'pine', 'mallory']) {
        const res = await post(`/elections/${ID}/trustees`, generateTrusteeKey(ID, id).json);
        assert.equal(res.statusCode, 400, res.body);
        assert.deepEqual(errorOf(res), {
          error: 'unknown_trustee',
          message: `${id} is not a configured trustee`,
        });
      }
      const none = await rig.db.query('SELECT 1 FROM election_trustee_keys');
      assert.equal(none.rows.length, 0);

      // Uploaded in reverse order; finalize names the one still missing.
      for (const k of [...keys].reverse().slice(0, 3)) {
        const res = await post(`/elections/${ID}/trustees`, k.json);
        assert.equal(res.statusCode, 201, res.body);
      }
      const window = {
        opensAt: new Date(rig.clock.ms).toISOString(),
        closesAt: new Date(rig.clock.ms + DAY).toISOString(),
      };
      const missing = await post(`/elections/${ID}/finalize`, window);
      assert.equal(missing.statusCode, 409, missing.body);
      assert.deepEqual(errorOf(missing), {
        error: 'trustees_missing',
        message: 'missing trustee keys: federal',
      });
      assert.equal((await post(`/elections/${ID}/trustees`, keys[0]!.json)).statusCode, 201);

      const res = await post(`/elections/${ID}/finalize`, window);
      assert.equal(res.statusCode, 201, res.body);
      const d = ElectionDetailSchema.parse(res.json());
      assert.deepEqual(
        d.trustees.map((t) => t.trusteeId),
        FOUR,
      );
      assert.deepEqual(
        d.manifest!.manifest.trustees,
        keys.map((k) => k.json),
        'the manifest lists the four in config order',
      );
      const check = verifySignedManifest(d.manifest, manifestExpectations(rig.cfg, ID));
      assert.ok(check.ok, JSON.stringify(check));
      // The tiers (as trustees) are not what this config expects.
      assert.deepEqual(manifestExpectations(rig.cfg, ID).trusteeIds, FOUR);
      assert.notDeepEqual(
        listTiers(rig.cfg).map((t) => t.id),
        FOUR,
      );
    });
  },
);

describe(
  'federal election routes: names, team names and the year (Phase 5a)',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    const NAME = 'Spring Mayor’s Race';
    let rig: ElectionsRig;
    let authorization: string;
    before(async () => {
      rig = await startElectionsRig({ env: { DEMO_YEAR_ENABLED: 'true' } });
      ({ authorization } = await rig.admin());
    });
    after(async () => {
      await rig?.close();
    });
    const post = (url: string, body: unknown = {}) =>
      rig.inject('POST', url, { authorization, body });
    const nothingFor = async (id: string): Promise<void> => {
      const { rows } = await rig.db.query(
        `SELECT 1 FROM election_state WHERE election_id = $1
         UNION ALL SELECT 1 FROM election_ballot_labels WHERE election_id = $1`,
        [id],
      );
      assert.equal(rows.length, 0);
    };
    const labelsOf = (d: ElectionDetail, contestId: string): string[] =>
      d
        .manifest!.manifest.contests.find((c) => c.contestId === contestId)!
        .options.map((o) => o.label);

    it('create with a name and team names: stored, the detail title is the name, the log has neither', async () => {
      const id = 'phase5-named';
      const created = await post('/elections', {
        electionId: id,
        includeOptional: [VALE_REF],
        title: NAME,
        optionLabels: [
          { contestId: 'president', optionId: 'rivers', label: 'Team Rocket 🚀' },
          { contestId: 'president', optionId: 'vale', label: 'Équipe C' },
        ],
      });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(ElectionDetailSchema.parse(created.json()).title, NAME);
      const { rows } = await rig.db.query<{ title: string; option_labels: unknown }>(
        'SELECT title, option_labels FROM election_ballot_labels WHERE election_id = $1',
        [id],
      );
      assert.equal(rows[0]?.title, NAME);
      const stored = rows[0]?.option_labels as {
        contestId: string;
        optionId: string;
        label: string;
      }[];
      // Every option on this ballot, template order, with its effective label.
      assert.deepEqual(
        stored.filter((r) => r.contestId === 'president'),
        [
          { contestId: 'president', optionId: 'rivers', label: 'Team Rocket 🚀' },
          { contestId: 'president', optionId: 'summit', label: 'Blair Summit' },
          { contestId: 'president', optionId: 'meadow', label: 'Casey Meadow' },
          { contestId: 'president', optionId: 'skip', label: 'Skip this contest' },
          { contestId: 'president', optionId: 'vale', label: 'Équipe C' },
        ],
      );
      assert.equal(
        stored.length,
        rig.cfg.ballotTemplate.contests.reduce(
          (n, c) => n + c.options.filter((o) => o.optional !== true).length,
          1,
        ),
      );
      const audit = await rig.db.query<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM election_admin_actions WHERE election_id = $1 AND action = 'create'",
        [id],
      );
      assert.equal(audit.rows[0]?.detail['title'], NAME);
      assert.equal(audit.rows[0]?.detail['labels'], stored.length);

      // Finalize: a version 2 manifest with the year, the name and the team names.
      const d = await ceremony(rig, authorization, id);
      const m = d.manifest!.manifest;
      assert.equal(m.version, 2);
      assert.equal(m.version === 2 ? m.year : null, 2026);
      assert.equal(m.title, NAME);
      assert.deepEqual(labelsOf(d, 'president'), [
        'Team Rocket 🚀',
        'Blair Summit',
        'Casey Meadow',
        'Skip this contest',
        'Équipe C',
      ]);
      assert.deepEqual(labelsOf(d, 'governor-aurora'), [
        'Dana Frost',
        'Ellis Glacier',
        'Skip this contest',
      ]);
      const check = verifySignedManifest(d.manifest, manifestExpectations(rig.cfg, id));
      assert.ok(check.ok, JSON.stringify(check));
      const finalize = await rig.db.query<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM election_admin_actions WHERE election_id = $1 AND action = 'finalize'",
        [id],
      );
      assert.equal(finalize.rows[0]?.detail['year'], 2026);

      const all = JSON.stringify(rig.logs);
      for (const text of [NAME, 'Team Rocket', 'Équipe C']) {
        assert.ok(!all.includes(text), `no log line carries "${text}"`);
      }
    });

    it('without a name or labels: the template title and labels, still a version 2 manifest', async () => {
      const id = 'phase5-plain';
      assert.equal((await post('/elections', { electionId: id })).statusCode, 201);
      const d = await ceremony(rig, authorization, id);
      assert.equal(d.title, rig.cfg.ballotTemplate.title);
      assert.equal(d.manifest!.manifest.version, 2);
      assert.equal(d.manifest!.manifest.title, rig.cfg.ballotTemplate.title);
      assert.deepEqual(labelsOf(d, 'president'), [
        'Alex Rivers',
        'Blair Summit',
        'Casey Meadow',
        'Skip this contest',
      ]);
    });

    it('an election with no 0304 row finalizes with the template title and labels', async () => {
      const id = 'phase5-pre-0304';
      assert.equal(
        (
          await post('/elections', {
            electionId: id,
            title: 'Gone Before Finalize',
            optionLabels: [{ contestId: 'president', optionId: 'summit', label: 'Renamed' }],
          })
        ).statusCode,
        201,
      );
      await rig.db.query('SET session_replication_role = replica');
      try {
        await rig.db.query('DELETE FROM election_ballot_labels WHERE election_id = $1', [id]);
      } finally {
        await rig.db.query('RESET session_replication_role');
      }
      const got = ElectionDetailSchema.parse((await rig.inject('GET', `/elections/${id}`)).json());
      assert.equal(got.title, rig.cfg.ballotTemplate.title);
      const d = await ceremony(rig, authorization, id);
      assert.equal(d.manifest!.manifest.title, rig.cfg.ballotTemplate.title);
      assert.deepEqual(labelsOf(d, 'president'), [
        'Alex Rivers',
        'Blair Summit',
        'Casey Meadow',
        'Skip this contest',
      ]);
    });

    it('400 unknown_option_label: an option not on this ballot; nothing written', async () => {
      for (const optionLabels of [
        [{ contestId: 'president', optionId: 'vale', label: 'Team C' }], // optional, not included
        [{ contestId: 'president', optionId: 'nobody', label: 'Team X' }],
        [{ contestId: 'mayor', optionId: 'rivers', label: 'Team X' }],
      ]) {
        const res = await post('/elections', { electionId: 'phase5-bad-ref', optionLabels });
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(errorOf(res).error, 'unknown_option_label');
      }
      await nothingFor('phase5-bad-ref');
    });

    it('400 duplicate_label: two labels of one contest equal ignoring case; nothing written', async () => {
      for (const optionLabels of [
        [{ contestId: 'president', optionId: 'rivers', label: 'blair summit' }],
        [
          { contestId: 'president', optionId: 'rivers', label: 'Team A' },
          { contestId: 'president', optionId: 'summit', label: 'TEAM A' },
        ],
      ]) {
        const res = await post('/elections', { electionId: 'phase5-dup', optionLabels });
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(errorOf(res).error, 'duplicate_label');
      }
      // The same label in two different contests is fine.
      const ok = await post('/elections', {
        electionId: 'phase5-dup-ok',
        optionLabels: [
          { contestId: 'president', optionId: 'rivers', label: 'Team A' },
          { contestId: 'governor-aurora', optionId: 'frost', label: 'Team A' },
        ],
      });
      assert.equal(ok.statusCode, 201, ok.body);
      await nothingFor('phase5-dup');
    });

    it('400 bad_request: a name or label out of bounds, or a ref listed twice', async () => {
      const ref = (label: string) => [{ contestId: 'president', optionId: 'rivers', label }];
      for (const body of [
        { title: 'x'.repeat(81) },
        { title: '' },
        { title: ' Padded' },
        { title: 'Bidi \u202E override' },
        { title: 'Line\nbreak' },
        { optionLabels: ref('y'.repeat(41)) },
        { optionLabels: ref('Zero\u200Bwidth') },
        { optionLabels: ref('Tab\there') },
        { optionLabels: ref('') },
        {
          optionLabels: [
            { contestId: 'president', optionId: 'rivers', label: 'One' },
            { contestId: 'president', optionId: 'rivers', label: 'Two' },
          ],
        },
      ]) {
        const res = await post('/elections', { electionId: 'phase5-bounds', ...body });
        assert.equal(res.statusCode, 400, JSON.stringify(body));
        assert.equal(errorOf(res).error, 'bad_request');
      }
      await nothingFor('phase5-bounds');
      // 40 characters (an astral emoji counts once) and an 80-character name are fine.
      const ok = await post('/elections', {
        electionId: 'phase5-bounds-ok',
        title: 'n'.repeat(80),
        optionLabels: ref(`${'z'.repeat(39)}🗳`),
      });
      assert.equal(ok.statusCode, 201, ok.body);
    });

    it('the year moved after finalize: open refuses 409 election_year_passed, nothing signed', async () => {
      const id = 'phase5-stale';
      assert.equal((await post('/elections', { electionId: id })).statusCode, 201);
      const d = await ceremony(rig, authorization, id);
      assert.equal(d.manifest!.manifest.version === 2 ? d.manifest!.manifest.year : null, 2026);
      const moved = await post('/demo-year', { year: 2027, confirm: true });
      assert.equal(moved.statusCode, 201, moved.body);
      const res = await post(`/elections/${id}/open`);
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(errorOf(res).error, 'election_year_passed');
      const { rows } = await rig.db.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM election_records WHERE election_id = $1',
        [id],
      );
      assert.equal(rows[0]?.n, 2);
      // An election finalized now belongs to 2027 and opens.
      const fresh = 'phase5-fresh';
      assert.equal((await post('/elections', { electionId: fresh })).statusCode, 201);
      const f = await ceremony(rig, authorization, fresh);
      assert.equal(f.manifest!.manifest.version === 2 ? f.manifest!.manifest.year : null, 2027);
      assert.equal((await post(`/elections/${fresh}/open`)).statusCode, 200);
    });
  },
);
