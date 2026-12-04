// '@vs/server-core/voting': casting a vote at every tier (DESIGN 10, 11.1; Phase 4b). One intake
// module for the county, its state and federal, the spoiled / check / mismatch routes, the roster
// (GET everywhere, POST /roster at the receivers) and the pieces the county's voter routes reuse.
export { createVotingExtension, MISMATCH_BUDGET_KEY } from './extension.js';
export {
  checkBallotStyleAndProofs,
  createIntake,
  parseCastRequest,
  storedTcFor,
} from './intake.js';
export type { Intake, IntakeOutcome } from './intake.js';
export { adjustTotals, applyBallotToTotals } from './totals.js';
export type { TotalsAdjustment, TotalsUpdate } from './totals.js';
export { STORED_BALLOT_COLUMNS, verifiedStoredRequest } from './stored.js';
export type { StoredBallotRowFull } from './stored.js';
export { checkBallot } from './check.js';
export { reportMismatch } from './mismatch.js';
export type { MismatchOutcome } from './mismatch.js';
export { spoilTrackingCode } from './spoiled.js';
export type { SpoilOutcome } from './spoiled.js';
export { confirmationForRow, signConfirmation } from './confirmation.js';
export type { ConfirmationRow } from './confirmation.js';
export { ALIAS_LOCK_CLASS, lockAlias, lockTc, TC_LOCK_CLASS } from './locks.js';
export {
  electionClosed,
  notOpenYet,
  outsideWindow,
  requireOpenElection,
  requireStateAfterAppend,
  scrubbedError,
  stateRefusal,
} from './gate.js';
export type { OpenElection } from './gate.js';
export { applyRosterChange, readRosterPage, rosterConflict, rosterKeysOf } from './roster-store.js';
export type {
  RosterChange,
  RosterConflict,
  RosterEntryBody,
  RosterKeyRow,
} from './roster-store.js';
export { registerRosterRoutes, verifyCountyRosterEntry } from './roster-routes.js';
