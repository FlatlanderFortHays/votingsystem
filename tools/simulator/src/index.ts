// '@vs/simulator' (DESIGN 20): the local simulator the demo runs in-process, and the pieces its
// tests use. No database code: after first-run setup it only calls the tiers' public HTTP APIs.
export { createSimulator } from './simulator.js';
export type { Simulator, SimulatorOptions } from './simulator.js';
export type { AccessGrant, AccessGrants, BootstrapCodes } from './context.js';
// Phase 5b: the cheat callback the demo hands over, and the Count job's trustee:decrypt hook.
export { CheatError } from './context.js';
export type {
  CheatCallback,
  CheatErrorCode,
  CheatMethod,
  CheatOutcome,
  CheatRequest,
  RunDecryptFn,
} from './context.js';
export { consoleSimLog, formatLogLine } from './log.js';
export type { SimLog, SimLogLevel } from './log.js';
export { SimJobError } from './errors.js';
export type { SimErrorCode } from './errors.js';
export {
  drawChoice,
  drawIncludeOptional,
  drawPopularity,
  LEADER_SHARE,
  MAX_LEAN,
  OPTIONAL_INCLUDE_PROBABILITY,
  OTHER_SHARE,
} from './popularity.js';
export type { ContestPopularity, Random } from './popularity.js';
export { simElectionId, trusteeCheck } from './create.js';
export type { CreateExpectations, TrusteeCheckResult } from './create.js';
export {
  readJsonFile,
  SIM_CHEATS_FORMAT,
  SIM_COUNT_FORMAT,
  SimCheatEntrySchema,
  SimCheatsFileSchema,
  SimCountFileSchema,
  SIM_DIR_MODE,
  SIM_ELECTION_FORMAT,
  SIM_ELECTION_V1_FORMAT,
  SIM_ELECTIONS_INDEX_FORMAT,
  SIM_VOTERS_V1_FORMAT,
  SimElectionsIndexFileSchema,
  SimRegistrationSchema,
  SIM_FILE_MODE,
  SIM_GRANTS_FILE_FORMAT,
  SIM_STATE_FORMAT,
  SIM_VOTERS_FORMAT,
  SIM_VOTES_FORMAT,
  SimDataError,
  SimElectionFileSchema,
  SimGrantsFileSchema,
  SimStateFileSchema,
  SimStore,
  SimVotersFileSchema,
  SimVotesFileSchema,
  writeJsonAtomic,
} from './store.js';
export type {
  SimCheatEntry,
  SimCheatsFile,
  SimCountFile,
  SimElectionFile,
  SimIndexEntry,
  SimRegistration,
  SimGrantsFile,
  SimStateFile,
  SimVoteEntry,
  SimVoter,
  SimVotersFile,
  SimVotesFile,
} from './store.js';
export type { RunVoteFn } from './context.js';
export { toStatusV3 } from './status-v3.js';
export { toJobViewV4, toStatusV4 } from './status-v4.js';
export { toJobViewV5, toStatusV5 } from './status-v5.js';
export { SIM_BODY_LIMIT } from './server.js';
