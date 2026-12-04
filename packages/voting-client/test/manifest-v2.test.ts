// Phase 5a (spec 12.5): a version 2 manifest (the election's own name, its year and renamed teams,
// signed by federal) loads into a ballot context with the manifest's names, the same way the
// website shows them; a v2 manifest whose contest structure differs from config is still refused.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildElectionRecord,
  buildManifest,
  manifestHash,
  signElectionRecord,
  signManifest,
} from '@vs/crypto/election';
import { generateTrusteeKey } from '@vs/crypto';
import type { ElectionManifest, ElectionRecord, SignedElectionRecord } from '@vs/shared';
import { choiceLabelFor, loadBallotContext, ManifestRefusedError } from '../src/index.js';
import {
  CFG,
  CLOSES,
  COUNTY,
  ELECTION,
  FEDERAL_SIGNER,
  makeDetail,
  makeWorld,
  OPENS,
  T0,
  TOKEN,
} from './fixtures.js';

const who = { countyId: COUNTY, electionId: ELECTION, token: TOKEN };
const TRUSTEES = CFG.trustees.map((t) => generateTrusteeKey(ELECTION, t.id).json);
const TITLE = 'Year 2027 Presidential Election';

function v2Manifest(): ElectionManifest {
  return buildManifest(CFG, {
    electionId: ELECTION,
    opensAt: OPENS,
    closesAt: CLOSES,
    trustees: TRUSTEES,
    year: 2027,
    title: TITLE,
    optionLabels: [
      { contestId: 'president', optionId: 'rivers', label: 'Team Red' },
      { contestId: 'president', optionId: 'summit', label: 'Équipe Bleue' },
      { contestId: 'sheriff-pine', optionId: 'spruce', label: 'Team <b>Spruce</b>' },
    ],
  });
}

function recordsFor(hash: string): SignedElectionRecord[] {
  const out: SignedElectionRecord[] = [];
  let prev: ElectionRecord | null = null;
  for (const state of ['DRAFT', 'KEY_CEREMONY', 'OPEN']) {
    const record = buildElectionRecord({
      electionId: ELECTION,
      prev,
      at: T0,
      manifestHash: state === 'OPEN' ? hash : null,
    });
    out.push(signElectionRecord(record, FEDERAL_SIGNER));
    prev = record;
  }
  return out;
}

/** A world whose county and federal both serve `manifest` (signed by the fake federal key). */
function worldWith(manifest: ElectionManifest) {
  const signed = signManifest(manifest, FEDERAL_SIGNER);
  const hash = manifestHash(manifest);
  const w = makeWorld();
  w.countyManifest = signed;
  w.detail = {
    ...makeDetail(recordsFor(hash)),
    title: manifest.title,
    manifest: signed,
    manifestHash: hash,
  };
  return w;
}

describe('loadBallotContext with a version 2 manifest (Phase 5a)', () => {
  test('the renamed teams and the election name come from the verified manifest', async () => {
    const manifest = v2Manifest();
    assert.equal(manifest.version, 2);
    const ctx = await loadBallotContext(worldWith(manifest).env, who);
    assert.equal(ctx.title, TITLE);
    assert.equal(ctx.manifest.version, 2);
    const president = ctx.contests.find((c) => c.contestId === 'president');
    assert.ok(president);
    assert.deepEqual(
      president.options.map((o) => o.label),
      ['Team Red', 'Équipe Bleue', 'Casey Meadow', 'Skip this contest'],
    );
    const sheriff = ctx.contests.find((c) => c.contestId === 'sheriff-pine');
    // Untrusted text is carried as text (the website renders it escaped).
    assert.equal(sheriff?.options[0]?.label, 'Team <b>Spruce</b>');
    // The governor contest keeps the template's labels.
    const governor = ctx.contests.find((c) => c.contestId === 'governor-aurora');
    assert.equal(governor?.options[0]?.label, 'Dana Frost');
    assert.match(
      choiceLabelFor(ctx, {
        president: 'summit',
        'governor-aurora': 'frost',
        'sheriff-pine': 'spruce',
      }),
      /President: Équipe Bleue/,
    );
  });

  test('a v2 manifest whose contest structure differs from config is refused', async () => {
    const good = v2Manifest();
    const contests = good.contests.map((c) =>
      c.contestId === 'president' ? { ...c, options: [...c.options].reverse() } : c,
    );
    const reordered = { ...good, contests } as ElectionManifest;
    await assert.rejects(
      loadBallotContext(worldWith(reordered).env, who),
      (e: unknown) => e instanceof ManifestRefusedError && e.reason === 'county_manifest_refused',
    );
  });
});
