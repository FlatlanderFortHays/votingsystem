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
export { SUPPORTED_ALGORITHM_IDS, WEBAUTHN_TIMEOUT_MS } from './webauthn.js';
export type {
  AuthService,
  EnrollmentPurpose,
  IssuedEnrollmentCode,
  PrincipalRole,
  PrincipalSummary,
  SessionInfo,
} from './contract.js';
