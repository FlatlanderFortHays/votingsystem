// web/src/lib/flags.ts (DESIGN 11.4; Phase 5b spec 9.2, 10.4): the cheating flags computed in the
// browser from public data. Flag 1: any tier's ballots or roster aliases above the state's
// registered voters. Flag 2: the three reconcile snapshots not all equal (two of three names the
// odd tier; an unreachable tier is "could not check", not a flag). The evidence: the reconcilers'
// alerts in plain words, grouped by who holds the ballots.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COUNTS_FORMAT,
  RECONCILE_SUMMARY_FORMAT,
  type AlertBody,
  type AlertRecord,
  type ReconcileSummary,
  type TierCounts,
} from '@vs/shared';
import { bytesToB64u, sha256, utf8Encode } from '@vs/crypto/ledger';
import {
  alertsDue,
  applyFlag2Grace,
  computeFlags,
  FLAG2_GRACE_MS,
  pendingText,
  countyDigestKey,
  evidenceLines,
  flagTableColumn,
  WAITING_EVIDENCE,
  type CountyFlags,
} from '../src/lib/flags.js';
import { cfg } from './helpers.js';

const E = 'sim-flags';
const AT = '2026-12-01T12:00:00.000Z';
const h = (label: string): string => bytesToB64u(sha256(utf8Encode(label)));

// pine and cedar are in aurora, harbor in borealis.
type Row = { ballots: number; registered?: number | null };

function counts(tier: string, kind: TierCounts['kind'], rows: Record<string, Row>): TierCounts {
  return {
    format: COUNTS_FORMAT,
    tier,
    kind,
    electionId: E,
    asOf: AT,
    counties: Object.entries(rows).map(([countyId, r]) => ({
      countyId,
      registeredVoters: kind === 'federal' ? null : (r.registered ?? 10),
      ballotCount: r.ballots,
      submissionCount: r.ballots,
    })),
  };
}

interface Snap {
  ballots: number;
  salt?: string;
  roster?: number;
}

function summary(
  tier: string,
  kind: ReconcileSummary['kind'],
  rows: Record<string, Snap>,
): ReconcileSummary {
  return {
    format: RECONCILE_SUMMARY_FORMAT,
    tier,
    kind,
    electionId: E,
    asOf: AT,
    counties: Object.entries(rows).map(([countyId, s]) => ({
      snapshot: {
        tier,
        electionId: E,
        countyId,
        ballotCount: s.ballots,
        submissionCount: s.ballots,
        activeSetHash: h(`active-${countyId}-${s.salt ?? ''}`),
        submissionSetHash: h(`subs-${countyId}-${s.salt ?? ''}`),
        totalsHash: h(`totals-${countyId}-${s.salt ?? ''}`),
        asOf: AT,
      },
      rosterAliases: s.roster ?? s.ballots,
    })),
  };
}

/** An honest world: every tier agrees, 6 ballots of 10 registered in each county. */
function world(
  over: {
    pine?: Partial<Record<'county' | 'state' | 'federal', Snap>>;
    registered?: number | null;
    drop?: string[];
  } = {},
) {
  const base: Snap = { ballots: 6 };
  const pine = { county: base, state: base, federal: base, ...over.pine };
  const reg = over.registered === undefined ? 10 : over.registered;
  const c = new Map<string, TierCounts>([
    ['pine', counts('pine', 'county', { pine: { ballots: pine.county.ballots } })],
    ['cedar', counts('cedar', 'county', { cedar: base })],
    ['harbor', counts('harbor', 'county', { harbor: base })],
    [
      'aurora',
      counts('aurora', 'state', {
        pine: { ballots: pine.state.ballots, registered: reg },
        cedar: base,
      }),
    ],
    ['borealis', counts('borealis', 'state', { harbor: base })],
    [
      'federal',
      counts('federal', 'federal', {
        pine: { ballots: pine.federal.ballots },
        cedar: base,
        harbor: base,
      }),
    ],
  ]);
  const s = new Map<string, ReconcileSummary>([
    ['pine', summary('pine', 'county', { pine: pine.county })],
    ['cedar', summary('cedar', 'county', { cedar: base })],
    ['harbor', summary('harbor', 'county', { harbor: base })],
    ['aurora', summary('aurora', 'state', { pine: pine.state, cedar: base })],
    ['borealis', summary('borealis', 'state', { harbor: base })],
    ['federal', summary('federal', 'federal', { pine: pine.federal, cedar: base, harbor: base })],
  ]);
  for (const id of over.drop ?? []) {
    c.delete(id);
    s.delete(id);
  }
  return { counts: c, summaries: s };
}

const flagsOf = (w: ReturnType<typeof world>, year = 2026): CountyFlags[] =>
  computeFlags(cfg, { electionId: E, year, ...w });
const pineOf = (w: ReturnType<typeof world>): CountyFlags =>
  flagsOf(w).find((f) => f.countyId === 'pine') as CountyFlags;

describe('computeFlags', () => {
  it('flags nothing in an honest world (config order)', () => {
    const flags = flagsOf(world());
    assert.deepEqual(
      flags.map((f) => f.countyId),
      ['pine', 'cedar', 'harbor'],
    );
    for (const f of flags) {
      assert.equal(f.flagged, false);
      assert.equal(f.flag1.flagged, false);
      assert.equal(f.flag2.flagged, false);
      assert.equal(f.flag2.decision?.outcome, 'agreed');
      assert.equal(f.registered, 10);
    }
    assert.deepEqual(flagsOf(world())[0]?.numbers.county, { ballots: 6, rosterAliases: 6 });
  });

  it('flag 1 by ballots at each tier', () => {
    const stuffed = { ballots: 12, salt: 'x' };
    const county = pineOf(world({ pine: { county: stuffed } }));
    assert.equal(county.flag1.flagged, true);
    assert.deepEqual(county.flag1.reasons, [
      "Pine County's database holds 12 ballots, but the State of Aurora has only 10 voters " +
        'registered there for 2026.',
      "Pine County's roster lists 12 voting aliases, but only 10 voters are registered there " +
        'for 2026.',
    ]);
    const state = pineOf(world({ pine: { state: { ...stuffed, roster: 6 } } }));
    assert.deepEqual(state.flag1.reasons, [
      "The State of Aurora's database holds 12 ballots of Pine County, but the State of Aurora " +
        'has only 10 voters registered there for 2026.',
    ]);
    const federal = pineOf(world({ pine: { federal: { ...stuffed, roster: 6 } } }));
    assert.match(
      federal.flag1.reasons[0] ?? '',
      /^Federal's database holds 12 ballots of Pine County/,
    );
    assert.ok(federal.flagged);
  });

  it('flag 1 by the roster alone', () => {
    const f = pineOf(world({ pine: { county: { ballots: 6, roster: 11, salt: 'r' } } }));
    assert.equal(f.flag1.flagged, true);
    assert.deepEqual(f.flag1.reasons, [
      "Pine County's roster lists 11 voting aliases, but only 10 voters are registered there " +
        'for 2026.',
    ]);
  });

  it('flag 1 cannot be checked without the state', () => {
    const f = pineOf(world({ registered: null }));
    // A state answer without the county row: registered stays unknown.
    assert.equal(f.flag1.flagged, false);
    const noState = flagsOf(world({ drop: ['aurora'] })).find((x) => x.countyId === 'pine');
    assert.equal(noState?.registered, null);
    assert.equal(noState?.flag1.flagged, false);
    assert.deepEqual(noState?.flag1.reasons, ['could not check: the state did not answer']);
  });

  it('flag 2 two of three names each odd role', () => {
    for (const [role, name] of [
      ['county', "Pine County's"],
      ['state', "the State of Aurora's"],
      ['federal', "Federal's"],
    ] as const) {
      const f = pineOf(world({ pine: { [role]: { ballots: 6, salt: 'odd' } } }));
      assert.equal(f.flag2.flagged, true, role);
      assert.equal(f.flag2.decision?.outcome, 'two_of_three');
      assert.equal(
        f.flag2.reason,
        `The databases don't match: ${name} differs from the other two.`,
      );
      assert.equal(f.flag1.flagged, false);
      assert.equal(f.flagged, true);
    }
  });

  it('flag 2 when all three differ, and when the two that answered differ', () => {
    const all = pineOf(
      world({ pine: { county: { ballots: 6, salt: 'a' }, state: { ballots: 6, salt: 'b' } } }),
    );
    assert.equal(all.flag2.reason, "The databases don't match: all three differ.");
    assert.equal(all.flag2.decision?.outcome, 'withheld');
    const two = flagsOf(
      world({ pine: { county: { ballots: 6, salt: 'a' } }, drop: ['federal'] }),
    ).find((f) => f.countyId === 'pine') as CountyFlags;
    assert.equal(two.flag2.flagged, true);
    assert.equal(
      two.flag2.reason,
      "Pine County's and the State of Aurora's databases differ (Federal did not answer).",
    );
  });

  it('an unreachable tier is "could not check", never a flag', () => {
    const one = flagsOf(world({ drop: ['federal', 'aurora'] })).find((f) => f.countyId === 'pine');
    assert.equal(one?.flag2.flagged, false);
    assert.equal(one?.flag2.decision, null);
    assert.equal(one?.flag2.unchecked, 'could not check: 2 of 3 databases did not answer');
    const two = flagsOf(world({ drop: ['federal'] })).find((f) => f.countyId === 'pine');
    assert.equal(two?.flag2.flagged, false);
    assert.match(
      two?.flag2.unchecked ?? '',
      /Federal did not answer \(the other two databases match\)/,
    );
  });

  it('the table column and the alerts key', () => {
    const w = world({ pine: { county: { ballots: 12, salt: 's' } } });
    const flags = flagsOf(w);
    const col = flagTableColumn(flags, cfg);
    assert.equal(col.header, 'Cheating flag');
    assert.equal(
      col.value('pine'),
      "Flagged: more votes than registered; the databases don't match (odd one: Pine County)",
    );
    assert.equal(col.value('cedar'), 'No');
    assert.equal(col.value('nowhere'), 'not checked');
    assert.equal(
      flagTableColumn(flags).value('pine'),
      "Flagged: more votes than registered; the databases don't match",
    );
    const k1 = countyDigestKey(cfg, w.summaries, E, 'pine');
    assert.equal(countyDigestKey(cfg, w.summaries, E, 'pine'), k1);
    assert.notEqual(countyDigestKey(cfg, world().summaries, E, 'pine'), k1);
  });
});

describe('alertsDue', () => {
  it('fetches on a change of digests, else every 30 s', () => {
    assert.equal(alertsDue(null, 'k', 0), true);
    assert.equal(alertsDue({ key: 'k', atMs: 1000 }, 'other', 1001), true);
    assert.equal(alertsDue({ key: 'k', atMs: 1000 }, 'k', 30_999), false);
    assert.equal(alertsDue({ key: 'k', atMs: 1000 }, 'k', 31_000), true);
  });
});

// ---- evidence ----

let nextId = 1;
const alias = (i: number): string => bytesToB64u(sha256(utf8Encode(`alias-${i}`)).slice(0, 16));
function alert(body: Record<string, unknown>): AlertRecord {
  const id = nextId++;
  return {
    id,
    status: 'open',
    createdAt: AT,
    boardSeq: id,
    body: { electionId: E, countyId: 'pine', detectedAt: AT, ...body } as AlertBody,
  };
}
const ballotAlert = (
  kind: 'missing_ballot' | 'extra_ballot',
  observer: string,
  peer: string,
  i: number,
) => alert({ kind, observer, peer, alias: alias(i), seq: 1, tc: h(`tc-${i}`) });

describe('applyFlag2Grace (F1: ballots in flight while voting is open)', () => {
  const odd = (salt: string) => flagsOf(world({ pine: { state: { ballots: 6, salt } } }));
  const none = new Map();

  it('a mismatch seen in one poll only is no flag while open; it shows the neutral line', () => {
    const t0 = 1_000_000;
    const first = applyFlag2Grace(odd('x'), {
      open: true,
      nowMs: t0,
      seen: new Map(),
      alerts: none,
      recheckSeconds: 10,
    });
    const pine = first.flags.find((f) => f.countyId === 'pine')!;
    assert.equal(pine.flag2.flagged, false);
    assert.equal(pine.flagged, false);
    assert.equal(pine.flag2.pending, pendingText(10));
    assert.match(pine.flag2.pending ?? '', /checked again in 10 s/);
    // The next poll the databases match again: nothing is remembered.
    const second = applyFlag2Grace(flagsOf(world()), {
      open: true,
      nowMs: t0 + 10_000,
      seen: first.seen,
      alerts: none,
      recheckSeconds: 10,
    });
    assert.equal(second.seen.size, 0);
    assert.ok(second.flags.every((f) => !f.flagged && f.flag2.pending === undefined));
  });

  it('the same mismatch lasting the grace is a flag; a moving one starts over', () => {
    const t0 = 1_000_000;
    let seen = applyFlag2Grace(odd('x'), {
      open: true,
      nowMs: t0,
      seen: new Map(),
      alerts: none,
      recheckSeconds: 10,
    }).seen;
    // Another odd tier: the clock starts again.
    const moved = applyFlag2Grace(flagsOf(world({ pine: { county: { ballots: 7, salt: 'y' } } })), {
      open: true,
      nowMs: t0 + FLAG2_GRACE_MS,
      seen,
      alerts: none,
      recheckSeconds: 10,
    });
    assert.equal(moved.flags.find((f) => f.countyId === 'pine')!.flag2.flagged, false);
    seen = moved.seen;
    const later = applyFlag2Grace(flagsOf(world({ pine: { county: { ballots: 9, salt: 'z' } } })), {
      open: true,
      nowMs: t0 + 2 * FLAG2_GRACE_MS,
      seen,
      alerts: none,
      recheckSeconds: 10,
    });
    const pine = later.flags.find((f) => f.countyId === 'pine')!;
    assert.equal(pine.flag2.flagged, true);
    assert.equal(pine.flagged, true);
  });

  it('a reconciler alert confirms it at once; after voting closes there is no grace', () => {
    const alerts = new Map([
      [
        'pine',
        {
          county: [ballotAlert('extra_ballot', 'pine', 'aurora', 1)],
          state: null,
          federal: null,
        },
      ],
    ]);
    const withAlert = applyFlag2Grace(odd('x'), {
      open: true,
      nowMs: 5,
      seen: new Map(),
      alerts,
      recheckSeconds: 10,
    });
    assert.equal(withAlert.flags.find((f) => f.countyId === 'pine')!.flag2.flagged, true);
    // An unreachable-peer alert alone does not confirm a difference.
    const unreachableOnly = new Map([
      [
        'pine',
        {
          county: [
            {
              ...ballotAlert('extra_ballot', 'pine', 'aurora', 1),
              body: {
                ...ballotAlert('extra_ballot', 'pine', 'aurora', 1).body,
                kind: 'peer_unreachable',
              },
            } as unknown as AlertRecord,
          ],
          state: null,
          federal: null,
        },
      ],
    ]);
    const notConfirmed = applyFlag2Grace(odd('x'), {
      open: true,
      nowMs: 5,
      seen: new Map(),
      alerts: unreachableOnly,
      recheckSeconds: 10,
    });
    assert.equal(notConfirmed.flags.find((f) => f.countyId === 'pine')!.flag2.flagged, false);
    const closed = applyFlag2Grace(odd('x'), {
      open: false,
      nowMs: 5,
      seen: new Map(),
      alerts: none,
      recheckSeconds: 30,
    });
    assert.equal(closed.flags.find((f) => f.countyId === 'pine')!.flag2.flagged, true);
  });
});

describe('evidenceLines', () => {
  it('stuffing: the county holds ballots that the state and federal do not', () => {
    const range = [0, 1, 2];
    const lines = evidenceLines(cfg, 'pine', {
      county: range.flatMap((i) => [
        ballotAlert('extra_ballot', 'pine', 'aurora', i),
        ballotAlert('extra_ballot', 'pine', 'federal', i),
      ]),
      state: range.map((i) => ballotAlert('missing_ballot', 'aurora', 'pine', i)),
      federal: range.map((i) => ballotAlert('missing_ballot', 'federal', 'pine', i)),
    });
    assert.deepEqual(lines, [
      "Pine County's database holds 3 ballots that the State of Aurora and Federal don't.",
    ]);
  });

  it('tossing: the state and federal hold ballots the county does not', () => {
    const lines = evidenceLines(cfg, 'pine', {
      county: [ballotAlert('missing_ballot', 'pine', 'aurora', 7)],
      state: [7, 8].map((i) => ballotAlert('extra_ballot', 'aurora', 'pine', i)),
      federal: [7, 8].map((i) => ballotAlert('extra_ballot', 'federal', 'pine', i)),
    });
    assert.deepEqual(lines, [
      "The State of Aurora and Federal hold 2 ballots that Pine County's database doesn't.",
    ]);
  });

  it('a state edit: its rows no longer match, and its sealed totals differ', () => {
    const totals = (observer: string, peer: string) =>
      alert({
        kind: 'totals_mismatch',
        observer,
        peer,
        totalsHashHere: h('a'),
        totalsHashPeer: h('b'),
      });
    const lines = evidenceLines(cfg, 'pine', {
      county: [totals('pine', 'aurora')],
      state: [
        totals('aurora', 'pine'),
        totals('aurora', 'federal'),
        ...[1, 2, 3].map((i) =>
          alert({
            kind: 'stored_ballot_invalid',
            observer: 'aurora',
            alias: alias(i),
            seq: 1,
            tc: h(`e${i}`),
          }),
        ),
      ],
      federal: [totals('federal', 'aurora')],
    });
    assert.deepEqual(lines, [
      "The State of Aurora's sealed totals differ from the other two databases'.",
      "3 of the State of Aurora's stored ballots no longer match their tracking codes (changed " +
        'after they were cast).',
    ]);
  });

  it('one changed ballot is singular', () => {
    const lines = evidenceLines(cfg, 'pine', {
      county: null,
      state: [
        alert({
          kind: 'stored_ballot_invalid',
          observer: 'aurora',
          alias: alias(1),
          seq: 1,
          tc: h('e1'),
        }),
      ],
      federal: null,
    });
    assert.deepEqual(lines, [
      "1 of the State of Aurora's stored ballots no longer matches its tracking code (changed " +
        'after it was cast).',
    ]);
  });

  it('an overflow adds "at least n in all" to its holding line', () => {
    const lines = evidenceLines(cfg, 'pine', {
      county: null,
      state: [
        ballotAlert('missing_ballot', 'aurora', 'pine', 1),
        alert({
          kind: 'diff_overflow',
          observer: 'aurora',
          peer: 'pine',
          itemCount: 140,
          recordedLimit: 100,
        }),
      ],
      federal: null,
    });
    assert.deepEqual(lines, [
      "Pine County's database holds 1 ballot that the State of Aurora doesn't (at least 140 in all).",
    ]);
  });

  it('other kinds, one line each; nothing yet: the waiting text', () => {
    const lines = evidenceLines(cfg, 'pine', {
      county: [
        alert({
          kind: 'conflicting_ballot',
          observer: 'pine',
          peer: 'federal',
          alias: alias(1),
          seq: 1,
          tcHere: h('x'),
          tcPeer: h('y'),
        }),
        alert({
          kind: 'peer_unreachable',
          observer: 'pine',
          peer: 'aurora',
          since: AT,
          reason: 'timeout',
        }),
      ],
      state: [
        alert({
          kind: 'snapshot_mismatch',
          observer: 'aurora',
          peer: 'federal',
          digestHere: {
            ballotCount: 1,
            submissionCount: 1,
            activeSetHash: h('1'),
            submissionSetHash: h('2'),
            totalsHash: h('3'),
          },
          digestPeer: {
            ballotCount: 2,
            submissionCount: 2,
            activeSetHash: h('4'),
            submissionSetHash: h('5'),
            totalsHash: h('6'),
          },
        }),
      ],
      federal: [
        // another county's alert is ignored
        {
          ...ballotAlert('missing_ballot', 'federal', 'cedar', 9),
          body: {
            ...ballotAlert('missing_ballot', 'federal', 'cedar', 9).body,
            countyId: 'cedar',
          } as AlertBody,
        },
      ],
    });
    assert.deepEqual(lines, [
      'Pine County and Federal hold different ballots under 1 ballot number.',
      "The State of Aurora and Federal report numbers their ballot lists don't explain.",
      'Pine County could not reach the State of Aurora for more than 5 minutes.',
    ]);
    assert.deepEqual(evidenceLines(cfg, 'pine', { county: [], state: null, federal: [] }), [
      WAITING_EVIDENCE,
    ]);
    assert.equal(
      WAITING_EVIDENCE,
      "Waiting for the reconcilers' alerts (they record what they find within about 50 seconds).",
    );
  });
});
