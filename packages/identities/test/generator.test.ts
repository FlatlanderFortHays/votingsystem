import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bytesToHex, concatBytes, lpUtf8, sha256, u32be } from '@vs/crypto/ledger';
import {
  CityNameSchema,
  IdentityInputSchema,
  nameKey,
  PostalCodeSchema,
  SIM_MAX_VOTERS_PER_COUNTY,
  SIM_VOTER_IDENTITY_OFFSET,
  type IdentityInput,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import {
  createRng,
  DMV_MOVERS,
  DMV_NAMESAKES_PER_COUNTY,
  DMV_REGULAR_PER_COUNTY,
  dmvSeed,
  FAMILY_NAMES,
  GIVEN_NAMES,
  layoutOfCounty,
  moverIdentity,
  moverIndexesForCounty,
  namesakeIdentity,
  REAL_TOWNS,
  regularIdentity,
  sampleIdentity,
  simulatedVoterIdentity,
  stateLayouts,
  STREETS,
  STREET_SUFFIXES,
  TOWN_SUFFIXES,
  type FakeIdentity,
  type StateLayout,
} from '../src/index.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const aurora = layoutOfCounty(cfg, 'pine');
const borealis = layoutOfCounty(cfg, 'harbor');

const identityOnly = ({ stateId: _s, countyId: _c, ...rest }: FakeIdentity): IdentityInput => rest;
const personKey = (i: IdentityInput): string =>
  `${nameKey(i.givenName, i.familyName)}|${i.dateOfBirth}`;

describe('createRng', () => {
  it('follows the documented stream: sha256(seed || u32be(k)), 4 bytes big-endian per draw', () => {
    const seed = sha256(concatBytes(lpUtf8('vs/identities/v1'), lpUtf8('test/label')));
    const stream = concatBytes(
      sha256(concatBytes(seed, u32be(0))),
      sha256(concatBytes(seed, u32be(1))),
    );
    const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
    const rng = createRng('test/label');
    for (let i = 0; i < 16; i++) assert.equal(rng.nextU32(), view.getUint32(i * 4, false));
  });

  it('is deterministic per label and differs between labels', () => {
    const a = createRng('x');
    const b = createRng('x');
    const c = createRng('y');
    const xs = [a.nextU32(), a.nextU32()];
    assert.deepEqual([b.nextU32(), b.nextU32()], xs);
    assert.notDeepEqual([c.nextU32(), c.nextU32()], xs);
  });

  it('int and pick', () => {
    const first = createRng('k').nextU32();
    assert.equal(createRng('k').int(7), first % 7);
    assert.equal(createRng('k').pick(['a', 'b', 'c']), ['a', 'b', 'c'][first % 3]);
    assert.throws(() => createRng('k').int(0), RangeError);
    assert.throws(() => createRng('k').pick([]), RangeError);
  });

  it('pins the first draws of one label', () => {
    const seed = sha256(concatBytes(lpUtf8('vs/identities/v1'), lpUtf8('regular/aurora/pine/0')));
    assert.equal(bytesToHex(seed).length, 64);
    const rng = createRng('regular/aurora/pine/0');
    const block0 = sha256(concatBytes(seed, u32be(0)));
    assert.equal(rng.nextU32(), new DataView(block0.buffer, block0.byteOffset).getUint32(0, false));
  });
});

describe('data lists', () => {
  it('have the documented sizes and pass the identity schemas', () => {
    assert.ok(GIVEN_NAMES.length >= 40);
    assert.ok(FAMILY_NAMES.length >= 40);
    assert.ok(STREETS.length >= 20);
    assert.deepEqual(STREET_SUFFIXES, ['St', 'Ave', 'Rd', 'Ln', 'Dr', 'Way']);
    assert.deepEqual(TOWN_SUFFIXES, ['Falls', 'Hollow', 'Crossing', 'Springs', 'Junction']);
    for (const list of [GIVEN_NAMES, FAMILY_NAMES, STREETS]) {
      for (const w of list) assert.match(w, /^[A-Za-z]+$/);
      assert.equal(new Set(list).size, list.length);
    }
  });
});

describe('layouts', () => {
  it('follow config order', () => {
    assert.deepEqual(stateLayouts(cfg), [
      { stateId: 'aurora', counties: ['pine', 'cedar'] },
      { stateId: 'borealis', counties: ['harbor'] },
    ]);
    assert.deepEqual(layoutOfCounty(cfg, 'cedar'), aurora);
    assert.throws(() => layoutOfCounty(cfg, 'nowhere'), /unknown county/);
  });

  it('mover indexes per county', () => {
    assert.deepEqual(moverIndexesForCounty(aurora, 'pine'), [0, 2, 4]);
    assert.deepEqual(moverIndexesForCounty(aurora, 'cedar'), [1, 3]);
    assert.deepEqual(moverIndexesForCounty(borealis, 'harbor'), [0, 1, 2, 3, 4]);
    assert.throws(() => moverIndexesForCounty(aurora, 'harbor'));
  });
});

describe('identities', () => {
  it('known answers (pin the exact algorithm)', () => {
    assert.deepEqual(regularIdentity(aurora, 'pine', 0), {
      givenName: 'Fenna',
      familyName: 'Rushford',
      dateOfBirth: '1958-04-23',
      addressLine1: '4290 Thistle St',
      city: 'Pine Crossing',
      postalCode: '69043',
      licenceNumber: 'AU01000000',
      ssn4: '2324',
      stateId: 'aurora',
      countyId: 'pine',
    });
    assert.deepEqual(moverIdentity(borealis, 0), {
      givenName: 'Oriel',
      familyName: 'Callow',
      dateOfBirth: '2003-08-02',
      addressLine1: '4841 Juniper St',
      city: 'Harbor Falls',
      postalCode: '75158',
      licenceNumber: 'BO00900000',
      ssn4: '5712',
      stateId: 'borealis',
      countyId: 'harbor',
    });
  });

  it('licence numbers', () => {
    assert.equal(regularIdentity(aurora, 'pine', 0).licenceNumber, 'AU01000000');
    assert.equal(regularIdentity(aurora, 'cedar', 199).licenceNumber, 'AU02000199');
    assert.equal(namesakeIdentity(aurora, 'cedar', 2).licenceNumber, 'AU02800002');
    assert.equal(moverIdentity(borealis, 0).licenceNumber, 'BO00900000');
    assert.equal(moverIdentity(aurora, 4).licenceNumber, 'AU00900004');
    assert.equal(
      regularIdentity({ stateId: 'q', counties: ['c'] }, 'c', 5).licenceNumber,
      'QX01000005',
    );
  });

  it('rejects out-of-range indexes and foreign counties', () => {
    assert.throws(() => regularIdentity(aurora, 'pine', DMV_REGULAR_PER_COUNTY), RangeError);
    assert.throws(() => regularIdentity(aurora, 'pine', -1), RangeError);
    assert.throws(() => namesakeIdentity(aurora, 'pine', DMV_NAMESAKES_PER_COUNTY), RangeError);
    assert.throws(() => moverIdentity(aurora, DMV_MOVERS), RangeError);
    assert.throws(() => regularIdentity(aurora, 'harbor', 0), /not in state/);
  });

  it('a namesake shares name and birth date with its regular twin, nothing else', () => {
    for (const countyId of aurora.counties) {
      for (let j = 0; j < DMV_NAMESAKES_PER_COUNTY; j++) {
        const twin = regularIdentity(aurora, countyId, j);
        const n = namesakeIdentity(aurora, countyId, j);
        assert.equal(n.givenName, twin.givenName);
        assert.equal(n.familyName, twin.familyName);
        assert.equal(n.dateOfBirth, twin.dateOfBirth);
        assert.equal(n.countyId, countyId);
        assert.notEqual(n.licenceNumber, twin.licenceNumber);
        assert.notEqual(n.ssn4, twin.ssn4);
      }
    }
  });

  it('a mover is the same person in every state with a per-state address', () => {
    for (let i = 0; i < DMV_MOVERS; i++) {
      const a = moverIdentity(aurora, i);
      const b = moverIdentity(borealis, i);
      assert.deepEqual(
        [a.givenName, a.familyName, a.dateOfBirth, a.ssn4],
        [b.givenName, b.familyName, b.dateOfBirth, b.ssn4],
      );
      assert.equal(a.countyId, aurora.counties[i % 2]);
      assert.equal(b.countyId, 'harbor');
      assert.notEqual(a.licenceNumber, b.licenceNumber);
    }
    // The S10 demo pair: mover 0 lives in pine (Aurora) and harbor (Borealis).
    assert.equal(moverIdentity(aurora, 0).countyId, 'pine');
    assert.equal(moverIdentity(borealis, 0).countyId, 'harbor');
  });
});

describe('dmvSeed', () => {
  for (const layout of [aurora, borealis]) {
    it(`${layout.stateId}: order, unique licences, every record schema-valid`, () => {
      const seed = dmvSeed(layout);
      const perCounty = DMV_REGULAR_PER_COUNTY + DMV_NAMESAKES_PER_COUNTY;
      assert.equal(seed.length, layout.counties.length * perCounty + DMV_MOVERS);
      layout.counties.forEach((countyId, ci) => {
        assert.deepEqual(seed[ci * perCounty], regularIdentity(layout, countyId, 0));
        assert.deepEqual(
          seed[ci * perCounty + DMV_REGULAR_PER_COUNTY],
          namesakeIdentity(layout, countyId, 0),
        );
      });
      assert.deepEqual(seed.at(-1), moverIdentity(layout, DMV_MOVERS - 1));
      assert.equal(new Set(seed.map((s) => s.licenceNumber)).size, seed.length);
      for (const s of seed) {
        const parsed = IdentityInputSchema.safeParse(identityOnly(s));
        assert.ok(parsed.success, `${s.licenceNumber}: ${parsed.error?.message ?? ''}`);
        assert.equal(s.stateId, layout.stateId);
        assert.ok(layout.counties.includes(s.countyId));
      }
      assert.deepEqual(dmvSeed(layout), seed, 'deterministic');
    });

    it(`${layout.stateId}: the only shared name + birth date pairs are the namesakes`, () => {
      const seen = new Map<string, FakeIdentity[]>();
      for (const s of dmvSeed(layout)) {
        const k = personKey(s);
        seen.set(k, [...(seen.get(k) ?? []), s]);
      }
      const expected = new Set(
        layout.counties.flatMap((c) =>
          Array.from({ length: DMV_NAMESAKES_PER_COUNTY }, (_, j) =>
            personKey(regularIdentity(layout, c, j)),
          ),
        ),
      );
      for (const [k, group] of seen) {
        if (group.length > 1) assert.ok(expected.has(k), `unexpected duplicate person ${k}`);
      }
    });
  }
});

describe('sampleIdentity', () => {
  it('returns schema-valid identities of the right kind, null where a kind has none', () => {
    for (const layout of [aurora, borealis]) {
      for (const countyId of layout.counties) {
        for (const index of [0, 1, 7, 1234]) {
          const r = sampleIdentity(layout, countyId, 'regular', index);
          assert.deepEqual(r, regularIdentity(layout, countyId, index % DMV_REGULAR_PER_COUNTY));
          const n = sampleIdentity(layout, countyId, 'namesake', index);
          assert.deepEqual(n, namesakeIdentity(layout, countyId, index % DMV_NAMESAKES_PER_COUNTY));
          const m = sampleIdentity(layout, countyId, 'mover', index);
          const movers = moverIndexesForCounty(layout, countyId);
          assert.deepEqual(m, moverIdentity(layout, movers[index % movers.length] as number));
          for (const x of [r, n, m]) {
            assert.ok(x !== null && IdentityInputSchema.safeParse(identityOnly(x)).success);
            assert.equal(x.countyId, countyId);
          }
        }
      }
    }
    const lonely = { stateId: 'zed', counties: ['a', 'b', 'c', 'd', 'e', 'f'] };
    assert.equal(sampleIdentity(lonely, 'f', 'mover', 0), null);
    assert.throws(() => sampleIdentity(aurora, 'pine', 'regular', -1), RangeError);
    assert.throws(() => sampleIdentity(aurora, 'pine', 'regular', 1.5), RangeError);
  });
});

// The 15 real counties of the default map (DESIGN 3), laid out by hand: no config load.
const REAL_LAYOUTS: StateLayout[] = [
  { stateId: 'texas', counties: ['dallas', 'tarrant', 'collin', 'denton', 'rockwall'] },
  { stateId: 'oklahoma', counties: ['love', 'carter', 'marshall', 'bryan', 'choctaw'] },
  {
    stateId: 'arkansas',
    counties: ['miller', 'little-river', 'sevier', 'hempstead', 'lafayette'],
  },
];

describe('real towns (the default map, DESIGN 20)', () => {
  it('REAL_TOWNS has exactly 5 schema-valid towns for each of the 15 counties', () => {
    const keys = REAL_LAYOUTS.flatMap((l) => l.counties.map((c) => `${l.stateId}/${c}`));
    assert.deepEqual(Object.keys(REAL_TOWNS).sort(), [...keys].sort());
    for (const key of keys) {
      const towns = REAL_TOWNS[key];
      assert.ok(towns, key);
      assert.equal(towns.length, 5, key);
      for (const t of towns) {
        assert.ok(CityNameSchema.safeParse(t.name).success, `${key}: ${t.name}`);
        assert.ok(PostalCodeSchema.safeParse(t.postalCode).success, `${key}: ${t.postalCode}`);
      }
    }
  });

  it('real counties use REAL_TOWNS with the same draws; fixture counties are unchanged', () => {
    const dallas = REAL_LAYOUTS[0] as StateLayout;
    const towns = REAL_TOWNS['texas/dallas'] ?? [];
    for (let i = 0; i < 40; i++) {
      const id = regularIdentity(dallas, 'dallas', i);
      const town = towns.find((t) => t.name === id.city);
      assert.ok(town, `dallas ${i}: ${id.city} is a real Dallas County town`);
      assert.equal(id.postalCode, town.postalCode);
      // Same draw: the town index is the one the generator would have used for a fictional name.
      const rng = createRng(`regular/texas/dallas/${i}`);
      for (let k = 0; k < 6; k++) rng.nextU32(); // given, family, dob, ssn4, number, street
      rng.nextU32(); // suffix
      assert.equal(towns[rng.int(5)]?.name, id.city);
    }
    // The fixture keeps the generated "<County> <suffix>" towns.
    for (let i = 0; i < 20; i++) {
      const id = regularIdentity(aurora, 'pine', i);
      assert.match(id.city, /^Pine (Falls|Hollow|Crossing|Springs|Junction)$/);
    }
  });

  for (const layout of REAL_LAYOUTS) {
    it(`${layout.stateId}: every DMV seed record parses and lives in a real town of its county`, () => {
      const seed = dmvSeed(layout);
      assert.equal(
        seed.length,
        layout.counties.length * (DMV_REGULAR_PER_COUNTY + DMV_NAMESAKES_PER_COUNTY) + DMV_MOVERS,
      );
      const licences = new Set<string>();
      for (const id of seed) {
        const parsed = IdentityInputSchema.safeParse(identityOnly(id));
        assert.ok(parsed.success, `${id.countyId} ${id.licenceNumber}`);
        const towns = REAL_TOWNS[`${layout.stateId}/${id.countyId}`] ?? [];
        assert.ok(
          towns.some((t) => t.name === id.city && t.postalCode === id.postalCode),
          `${id.licenceNumber}: town of ${id.countyId}`,
        );
        licences.add(id.licenceNumber);
      }
      assert.equal(licences.size, seed.length);
    });
  }
});

describe('simulatedVoterIdentity (DESIGN 20)', () => {
  it('is the DMV regular identity SIM_VOTER_IDENTITY_OFFSET + k', () => {
    assert.equal(SIM_VOTER_IDENTITY_OFFSET, 70);
    for (const k of [0, 1, 59, SIM_MAX_VOTERS_PER_COUNTY - 1]) {
      assert.deepEqual(
        simulatedVoterIdentity(aurora, 'pine', k),
        regularIdentity(aurora, 'pine', SIM_VOTER_IDENTITY_OFFSET + k),
      );
    }
    const dallas = REAL_LAYOUTS[0] as StateLayout;
    assert.deepEqual(
      simulatedVoterIdentity(dallas, 'dallas', 3),
      regularIdentity(dallas, 'dallas', 73),
    );
    // The last simulated voter is the last DMV regular identity.
    assert.equal(SIM_VOTER_IDENTITY_OFFSET + SIM_MAX_VOTERS_PER_COUNTY, DMV_REGULAR_PER_COUNTY);
  });

  it('never overlaps the website regular samples 0..69', () => {
    const samples = new Set<string>();
    for (let i = 0; i < SIM_VOTER_IDENTITY_OFFSET; i++) {
      samples.add(regularIdentity(aurora, 'pine', i).licenceNumber);
    }
    for (let k = 0; k < SIM_MAX_VOTERS_PER_COUNTY; k++) {
      assert.equal(samples.has(simulatedVoterIdentity(aurora, 'pine', k).licenceNumber), false);
    }
  });

  it('refuses k outside 0..129 and foreign counties', () => {
    for (const k of [-1, SIM_MAX_VOTERS_PER_COUNTY, 1.5, Number.NaN]) {
      assert.throws(() => simulatedVoterIdentity(aurora, 'pine', k), RangeError);
    }
    assert.throws(() => simulatedVoterIdentity(aurora, 'harbor', 0), /not in state/);
  });
});
