// GET /sim/status/v4 for the site deployed at 0e245c0 (Phase 5a spec 7.8; deploy order, DESIGN 17):
// that site parses the status with strict schemas and a closed job-kind enum, so the route keeps
// serving the frozen `vs-sim-status/v4` document, projected from the v5 status (GET
// /sim/status/v5). A create job shows as the old 'randomize' kind with the old result; a register
// result loses its per-year fields; a next_year job (a kind the old site does not know) shows as
// `job: null`; `electionId` is dropped from the job view; `limits` keeps only the v4 keys; the
// `election` and `voting` fields describe the newest simulator election. The 202 answers of
// POST /sim/randomize, /sim/register, /sim/vote and /sim/close are toJobViewV4 of the started job.
// Key order follows the v4 document. The frozen v3 document is toStatusV3(toStatusV4(v5)).
// Phase 5b: v5 is itself a frozen projection of v6 (status-v5.ts toStatusV5), so the chain is
// v6 -> v5 -> v4 -> v3; a count or cheat job is already `job: null` in v5.
import {
  SIM_STATUS_FORMAT,
  type SimJobResult,
  type SimJobViewV5,
  type SimJobView,
  type SimLimits,
  type SimStatus,
  type SimStatusV5,
  type SimVotingSummary,
} from '@vs/shared';
import type { SimIndexEntry } from './store.js';

/** A v5 job view as v4 (null for a next_year job, which the v4 enum does not know). */
export function toJobViewV4(job: SimJobViewV5 | null): SimJobView | null {
  if (job === null || job.kind === 'next_year') return null;
  let result: SimJobResult | null = null;
  const r = job.result;
  if (r !== null) {
    switch (r.kind) {
      case 'create':
        result = {
          kind: 'randomize',
          electionId: r.electionId,
          includeOptional: structuredClone(r.includeOptional),
          manifestHash: r.manifestHash,
          followers: { ...r.followers },
        };
        break;
      case 'register':
        result = {
          kind: 'register',
          counties: r.counties.map((c) => ({
            countyId: c.countyId,
            target: c.target,
            enrolled: c.enrolled,
            waiting: c.waiting,
            failed: c.failed,
          })),
        };
        break;
      case 'next_year':
        return null; // never reached: the kind is next_year
      default:
        result = structuredClone(r);
    }
  }
  return {
    jobId: job.jobId,
    kind: job.kind === 'create' ? 'randomize' : job.kind,
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    step: job.step,
    done: job.done,
    total: job.total,
    error: job.error === null ? null : { ...job.error },
    result,
  };
}

/** The v4 limits: exactly the keys of SimLimitsSchema. */
function limitsV4(l: SimStatusV5['limits']): SimLimits | null {
  if (l === null) return null;
  return {
    statusPerClient: { ...l.statusPerClient },
    jobsPerClient: { ...l.jobsPerClient },
    randomizePerClient: { ...l.randomizePerClient },
    randomizeGlobal: { ...l.randomizeGlobal },
    grantsPerClient: { ...l.grantsPerClient },
    grantsGlobal: { ...l.grantsGlobal },
    myCodePerClient: { ...l.myCodePerClient },
    votePerClient: { ...l.votePerClient },
    voteGlobal: { ...l.voteGlobal },
    closePerClient: { ...l.closePerClient },
    closeGlobal: { ...l.closeGlobal },
    grantsTotal: l.grantsTotal,
    keptElections: l.keptElections,
  };
}

/**
 * The frozen v4 document from the v5 one. `newest` is the newest index entry (the v4 `election`:
 * its includeOptional is not in the v5 election view).
 */
export function toStatusV4(v5: SimStatusV5, newest: SimIndexEntry | null): SimStatus {
  const top = v5.elections[0];
  const voting: SimVotingSummary | null =
    top === undefined ||
    top.voting === null ||
    newest === null ||
    top.electionId !== newest.electionId
      ? null
      : { electionId: top.electionId, counties: structuredClone(top.voting.counties) };
  return {
    format: SIM_STATUS_FORMAT,
    ready: v5.ready,
    setup: structuredClone(v5.setup),
    election:
      newest === null
        ? null
        : {
            electionId: newest.electionId,
            includeOptional: structuredClone(newest.includeOptional),
            createdAt: newest.createdAt,
          },
    voters: v5.voters.map((v) => ({
      countyId: v.countyId,
      defaultTarget: v.defaultTarget,
      simulated: v.simulated,
      enrolled: v.enrolled,
    })),
    job: toJobViewV4(v5.job),
    mode: v5.mode,
    codesWaiting: v5.codesWaiting,
    autoApprove: structuredClone(v5.autoApprove),
    access: structuredClone(v5.access),
    limits: limitsV4(v5.limits),
    voting,
  };
}
