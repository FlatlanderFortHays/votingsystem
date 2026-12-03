// '@vs/server-core/auth': the authn runtime (passkeys, sessions, enrollment codes). The contract
// types (AuthService, SessionInfo, ...) are also exported from the main '@vs/server-core' barrel.
export { createAuthService } from './service.js';
export {
  bootstrapAdmin,
  bootstrapPrincipal,
  bootstrapRegistrar,
  type BootstrapResult,
} from './bootstrap.js';
export { ENROLLMENT_CODE_MAX_ATTEMPTS } from './enrollment-codes.js';
export { MAX_ACTIVE_PASSKEYS } from './passkeys.js';
export { SESSION_TOUCH_MS } from './sessions.js';
export { HASH_TAGS } from './tokens.js';
export {
  clientDataIsTopLevel,
  registrationOptions,
  SUPPORTED_ALGORITHM_IDS,
  verifyAuthentication,
  verifyRegistration,
  WEBAUTHN_TIMEOUT_MS,
} from './webauthn.js';
export type { RpSettings, VerifiedCredential } from './webauthn.js';
export {
  consumeChallenge,
  deleteOpenVotingKeyChallenges,
  deleteStaleChallenges,
  insertChallenge,
} from './challenges.js';
export type { ChallengeFlow, ConsumedChallenge, NewChallengeInput } from './challenges.js';
export { passkeyExists } from './passkeys.js';
export { sessionStillValid } from './sessions.js';
export { newUserHandle } from './tokens.js';
export type {
  AuthService,
  EnrollmentPurpose,
  IssuedEnrollmentCode,
  PrincipalRole,
  PrincipalSummary,
  SessionInfo,
} from './contract.js';
