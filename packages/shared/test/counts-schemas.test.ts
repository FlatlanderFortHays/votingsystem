// GET /counts wire shapes (DESIGN 11.4, 14): the query and TierCounts with its null rules.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { z } from 'zod';
import {
  COUNTS_FORMAT,
  CountsQuerySchema,
  CountyCountsSchema,
  TierCountsSchema,
} from '../src/index.js';

const T0 = '2026-12-01T00:00:00.000Z';

const ok = (schema: z.ZodType, value: unknown): void => {
  const r = schema.safeParse(value);
  assert.equal(r.success, true, r.success ? '' : JSON.stringify(r.error.issues));
};
const bad = (schema: z.ZodType, value: unknown): void => {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
};

const county = (countyId: string, registeredVoters: number | null, ballots: number | null) => ({
  countyId,
  registeredVoters,
  ballotCount: ballots,
  submissionCount: ballots,
});
const stateCounts = {
  format: COUNTS_FORMAT,
  tier: 'aurora',
  kind: 'state',
  electionId: null,
  asOf: T0,
  counties: [county('pine', 3, null), county('cedar', 0, null)],
};

describe('CountsQuerySchema', () => {
  test('optional election id, nothing else', () => {
    ok(CountsQuerySchema, {});
    ok(CountsQuerySchema, { election: 'sim-20261201-120000' });
    bad(CountsQuerySchema, { election: '-bad' });
    bad(CountsQuerySchema, { election: 'x', extra: '1' });
    bad(CountsQuerySchema, { electionId: 'x' });
  });
});

describe('CountyCountsSchema', () => {
  test('counts are non-negative integers or null', () => {
    ok(CountyCountsSchema, county('pine', 0, 0));
    ok(CountyCountsSchema, county('pine', null, null));
    bad(CountyCountsSchema, county('pine', -1, null));
    bad(CountyCountsSchema, county('pine', 1.5, null));
    bad(CountyCountsSchema, county('Pine', 1, null));
    bad(CountyCountsSchema, { ...county('pine', 1, null), extra: 1 });
  });
});

describe('TierCountsSchema', () => {
  test('a state answer without ?election=', () => {
    ok(TierCountsSchema, stateCounts);
  });

  test('with ?election= the ballot fields are numbers', () => {
    ok(TierCountsSchema, {
      ...stateCounts,
      electionId: 'sim-1',
      counties: [county('pine', 3, 0), county('cedar', 0, 2)],
    });
    // null ballot fields with an election id
    bad(TierCountsSchema, { ...stateCounts, electionId: 'sim-1' });
    // only one of the two ballot fields set
    bad(TierCountsSchema, {
      ...stateCounts,
      electionId: 'sim-1',
      counties: [{ ...county('pine', 3, 0), submissionCount: null }],
    });
  });

  test('without ?election= the ballot fields are null', () => {
    bad(TierCountsSchema, { ...stateCounts, counties: [county('pine', 3, 0)] });
    bad(TierCountsSchema, {
      ...stateCounts,
      counties: [{ ...county('pine', 3, null), submissionCount: 0 }],
    });
  });

  test('registeredVoters is null exactly at federal', () => {
    ok(TierCountsSchema, {
      ...stateCounts,
      tier: 'federal',
      kind: 'federal',
      counties: [county('pine', null, null), county('harbor', null, null)],
    });
    bad(TierCountsSchema, {
      ...stateCounts,
      tier: 'federal',
      kind: 'federal',
      counties: [county('pine', 0, null)],
    });
    bad(TierCountsSchema, { ...stateCounts, counties: [county('pine', null, null)] });
    ok(TierCountsSchema, {
      ...stateCounts,
      tier: 'pine',
      kind: 'county',
      counties: [county('pine', 7, null)],
    });
    bad(TierCountsSchema, {
      ...stateCounts,
      tier: 'pine',
      kind: 'county',
      counties: [county('pine', null, null)],
    });
  });

  test('county ids unique; 1..256 counties; strict; format tag', () => {
    bad(TierCountsSchema, {
      ...stateCounts,
      counties: [county('pine', 1, null), county('pine', 2, null)],
    });
    bad(TierCountsSchema, { ...stateCounts, counties: [] });
    bad(TierCountsSchema, {
      ...stateCounts,
      counties: Array.from({ length: 257 }, (_, i) => county(`c${i}`, 0, null)),
    });
    bad(TierCountsSchema, { ...stateCounts, extra: 1 });
    bad(TierCountsSchema, { ...stateCounts, format: 'vs-counts/v2' });
    bad(TierCountsSchema, { ...stateCounts, kind: 'city' });
    bad(TierCountsSchema, { ...stateCounts, asOf: '2026-12-01' });
  });
});
