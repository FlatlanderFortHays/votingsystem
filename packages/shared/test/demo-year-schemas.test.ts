// Phase 5a: federal's signed "Start next year" record, the GET /demo-year status every tier serves,
// and the POST /demo-year request. Shapes only (the signature is @vs/crypto's).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { z } from 'zod';
import {
  BoardBodySchemas,
  DEMO_YEAR_RECORD_FORMAT,
  DEMO_YEAR_STATUS_FORMAT,
  DemoYearRecordSchema,
  DemoYearStatusSchema,
  MAX_DEMO_YEAR_RECORDS,
  SignedDemoYearRecordSchema,
  StartNextYearRequestSchema,
  validateBoardBody,
} from '../src/index.js';

const SIG = 'A'.repeat(86);
const T0 = '2026-12-03T12:00:00.000Z';
const ok = (schema: z.ZodType, value: unknown): void => {
  const r = schema.safeParse(value);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
};
const bad = (schema: z.ZodType, value: unknown): void => {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
};

const record = { format: DEMO_YEAR_RECORD_FORMAT, year: 2027, at: T0 };
const signed = { record, signature: SIG };
const status = {
  format: DEMO_YEAR_STATUS_FORMAT,
  tier: 'pine',
  enabled: true,
  calendarYear: 2026,
  currentYear: 2027,
  records: [signed],
};

describe('the year record', () => {
  test('formats', () => {
    assert.equal(DEMO_YEAR_RECORD_FORMAT, 'vs-demo-year/v1');
    assert.equal(DEMO_YEAR_STATUS_FORMAT, 'vs-demo-year-status/v1');
    assert.equal(MAX_DEMO_YEAR_RECORDS, 100);
  });
  test('record and signed record: strict', () => {
    ok(DemoYearRecordSchema, record);
    ok(SignedDemoYearRecordSchema, signed);
    bad(DemoYearRecordSchema, { ...record, format: 'vs-demo-year/v2' });
    bad(DemoYearRecordSchema, { ...record, year: 1999 });
    bad(DemoYearRecordSchema, { ...record, year: 2027.5 });
    bad(DemoYearRecordSchema, { ...record, at: 'now' });
    bad(DemoYearRecordSchema, { ...record, electionId: 'x' });
    bad(SignedDemoYearRecordSchema, { record, signature: 'short' });
    bad(SignedDemoYearRecordSchema, { ...signed, signer: 'federal' });
  });
  test('a demo_year board entry carries the signed record word for word', () => {
    assert.equal(BoardBodySchemas.demo_year, SignedDemoYearRecordSchema);
    assert.deepEqual(validateBoardBody('demo_year', signed), { ok: true });
    assert.equal(validateBoardBody('demo_year', record).ok, false);
  });
});

describe('GET /demo-year status', () => {
  test('parses; currentYear is never below calendarYear', () => {
    ok(DemoYearStatusSchema, status);
    ok(DemoYearStatusSchema, { ...status, enabled: false, currentYear: 2026 });
    ok(DemoYearStatusSchema, { ...status, records: [] });
    bad(DemoYearStatusSchema, { ...status, currentYear: 2025 });
    bad(DemoYearStatusSchema, { ...status, tier: 'Pine' });
    bad(DemoYearStatusSchema, { ...status, extra: true });
    bad(DemoYearStatusSchema, {
      ...status,
      records: Array.from({ length: MAX_DEMO_YEAR_RECORDS + 1 }, () => signed),
    });
  });
});

describe('POST /demo-year request', () => {
  test('a year and an explicit confirm', () => {
    ok(StartNextYearRequestSchema, { year: 2027, confirm: true });
    bad(StartNextYearRequestSchema, { year: 2027 });
    bad(StartNextYearRequestSchema, { year: 2027, confirm: false });
    bad(StartNextYearRequestSchema, { year: 2101, confirm: true });
    bad(StartNextYearRequestSchema, { year: 2027, confirm: true, force: true });
  });
});
