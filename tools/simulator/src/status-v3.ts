// GET /sim/status for sites built before Phase 4b (Phase 4b spec 2.5, 6.1; deploy order, DESIGN
// 17): the deployed site parses the status with strict schemas and a closed job-kind enum, so the
// route keeps serving the frozen `vs-sim-status/v3` document. It is a projection of the v4 status
// (GET /sim/status/v4): `voting` is dropped, `limits` keeps only the v3 keys, and a vote or close
// job (kinds the old site does not know) shows as `job: null`. Key order follows the v3 document.
import {
  SIM_STATUS_V3_FORMAT,
  type SimJobViewV3,
  type SimLimitsV3,
  type SimStatus,
  type SimStatusV3,
} from '@vs/shared';

export function toStatusV3(v4: SimStatus): SimStatusV3 {
  const job: SimJobViewV3 | null =
    v4.job === null || v4.job.kind === 'vote' || v4.job.kind === 'close'
      ? null
      : (structuredClone(v4.job) as SimJobViewV3);
  const l = v4.limits;
  const limits: SimLimitsV3 | null =
    l === null
      ? null
      : {
          statusPerClient: { ...l.statusPerClient },
          jobsPerClient: { ...l.jobsPerClient },
          randomizePerClient: { ...l.randomizePerClient },
          randomizeGlobal: { ...l.randomizeGlobal },
          grantsPerClient: { ...l.grantsPerClient },
          grantsGlobal: { ...l.grantsGlobal },
          myCodePerClient: { ...l.myCodePerClient },
          grantsTotal: l.grantsTotal,
          keptElections: l.keptElections,
        };
  return {
    format: SIM_STATUS_V3_FORMAT,
    ready: v4.ready,
    setup: structuredClone(v4.setup),
    election: structuredClone(v4.election),
    voters: structuredClone(v4.voters),
    job,
    mode: v4.mode,
    codesWaiting: v4.codesWaiting,
    autoApprove: structuredClone(v4.autoApprove),
    access: structuredClone(v4.access),
    limits,
  };
}
