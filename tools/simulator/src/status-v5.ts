// GET /sim/status/v5 for the site deployed at bd3c087 (Phase 5b spec 8.6; deploy order, DESIGN 17):
// that site parses the v5 document with strict schemas and a closed job-kind enum, so since Phase
// 5b the route serves a FROZEN projection of the v6 status (GET /sim/status/v6), exactly as v4
// was frozen in Phase 5a. A count or cheat job (kinds the v5 enum does not know) shows as
// `job: null`; each election loses its `cheats` and `count`; `cheat` is dropped; `limits` keeps
// only the v5 keys. Key order follows the v5 document. The 202 answers of POST /sim/elections and
// /sim/next-year are toJobViewV5 of the started job (never null for those kinds).
import {
  SIM_STATUS_V5_FORMAT,
  SimLimitsV5Schema,
  type SimElectionView,
  type SimJobResultV5,
  type SimJobViewV5,
  type SimJobViewV6,
  type SimLimitsV5,
  type SimRate,
  type SimStatusV5,
  type SimStatusV6,
} from '@vs/shared';

/** null for a count or cheat job (kinds the v5 enum does not know); else the same view. */
export function toJobViewV5(job: SimJobViewV6 | null): SimJobViewV5 | null {
  if (job === null || job.kind === 'count' || job.kind === 'cheat') return null;
  const r = job.result;
  // A job of a v5 kind only ever carries a result of its own kind (the schema's rule).
  const result: SimJobResultV5 | null =
    r === null || r.kind === 'count' || r.kind === 'cheat' ? null : structuredClone(r);
  return {
    jobId: job.jobId,
    kind: job.kind,
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    step: job.step,
    done: job.done,
    total: job.total,
    error: job.error === null ? null : { ...job.error },
    result,
    electionId: job.electionId,
  };
}

/** The v5 limits: exactly the keys of SimLimitsV5Schema, in its order. */
function limitsV5(l: SimStatusV6['limits']): SimLimitsV5 | null {
  if (l === null) return null;
  const out: Record<string, SimRate | number> = {};
  for (const key of Object.keys(SimLimitsV5Schema.shape) as (keyof SimLimitsV5)[]) {
    const value = l[key];
    out[key] = typeof value === 'number' ? value : { ...value };
  }
  return out as SimLimitsV5;
}

/**
 * The frozen v5 document: exactly the v5 keys, in the v5 key order. elections lose `cheats` and
 * `count`; limits keep only SimLimitsV5Schema's keys; `cheat` is dropped; job via toJobViewV5.
 */
export function toStatusV5(v6: SimStatusV6): SimStatusV5 {
  return {
    format: SIM_STATUS_V5_FORMAT,
    mode: v6.mode,
    ready: v6.ready,
    setup: structuredClone(v6.setup),
    year: { ...v6.year },
    elections: v6.elections.map((e): SimElectionView => ({
      electionId: e.electionId,
      title: e.title,
      year: e.year,
      createdAt: e.createdAt,
      teams: structuredClone(e.teams),
      voting: e.voting === null ? null : structuredClone(e.voting),
    })),
    voters: structuredClone(v6.voters),
    job: toJobViewV5(v6.job),
    codesWaiting: v6.codesWaiting,
    checkInsWaiting: v6.checkInsWaiting,
    autoApprove: structuredClone(v6.autoApprove),
    access: structuredClone(v6.access),
    limits: limitsV5(v6.limits),
  };
}
