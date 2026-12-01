// Human-readable text for errors, application statuses and reasons. Pure (no DOM, no Vite).
import type { ApplicationReason, ApplicationStatus } from '@vs/shared';
import { ApiError } from './api.js';
import { NOT_DEPLOYED_MESSAGE, TierNotDeployedError } from './tiers.js';

const API_MESSAGES: Record<string, string> = {
  network_error: 'The server could not be reached. Check that the tier servers are running.',
  bad_response: 'The server sent an unexpected response.',
  bad_request: 'The server did not accept the request. Check the form and try again.',
  wrong_county: 'This application was sent to the wrong county.',
  invalid_code:
    'This enrollment code is not valid. It may be mistyped, expired (codes last 15 minutes), ' +
    'already used, or locked after too many attempts. Ask your county registrar for a new one.',
  unauthenticated: 'You are not signed in, or your session has ended. Please sign in again.',
  session_expired: 'Your session has expired. Please sign in again.',
  forbidden: 'This account is not allowed to do that.',
  too_many_passkeys: 'This account already has the maximum number of passkeys (10).',
  credential_exists: 'This passkey is already registered.',
  registration_failed:
    'The passkey could not be verified. Make sure you are on the right site and that your ' +
    'device asks for your PIN, fingerprint or face.',
  challenge_invalid: 'The passkey request expired or was already used. Please start again.',
  login_failed:
    'Sign-in failed. The passkey may belong to a different county, or it may have been ' +
    'replaced during passkey recovery.',
  not_found: 'Not found. Check the code and the county.',
  invalid_status: 'This application is no longer waiting for a decision. Refresh the queue.',
  state_unavailable:
    'The state server could not be reached, so the DMV check could not run. Nothing was ' +
    'changed; try again in a moment.',
  not_registered: 'This application is not registered (yet), so no enrollment code can be issued.',
  already_enrolled: 'This voter already has a passkey. Use passkey recovery if they lost it.',
  not_enrolled: 'This voter has no passkey yet. Issue an enrollment code instead.',
  // election lifecycle (federal admin routes)
  unknown_election: 'There is no election with this id at the federal tier.',
  election_exists: 'An election with this id already exists. Election ids are never reused.',
  invalid_state:
    'The election is not in the right state for this step (someone may have moved it on). ' +
    'Refresh and try again.',
  unknown_trustee: 'This key is for a trustee that is not configured for this election.',
  invalid_trustee_key:
    'The federal tier refused this trustee key: its proof of knowledge does not verify for this ' +
    'election and trustee.',
  trustee_exists: 'This trustee has already uploaded a key. Keys cannot be replaced.',
  duplicate_key: 'Another trustee already uploaded this same public key.',
  manifest_exists: 'The manifest is already finalized for this election.',
  manifest_missing: 'Finalize the manifest before opening the election.',
  manifest_finalized: 'The manifest is already finalized, so trustee keys can no longer change.',
  bad_window: 'The closing time must be in the future.',
  config_incomplete:
    "The federal tier's config is missing a tier public key, so the manifest cannot be built.",
  unknown_optional_option:
    'The federal tier does not know one of the chosen optional ballot options. Reload the page.',
  // the local simulator (test controls)
  job_running: 'The simulator is already running a job. Wait for it to finish.',
  forbidden_origin:
    'The simulator only accepts requests from the local website. Open the site at ' +
    'http://localhost:5173.',
  forbidden_host: 'The simulator refused this request. Open the site at http://localhost:5173.',
};

/** Codes whose server message carries the useful detail (it is shown, escaped, as text). */
const SERVER_DETAIL_CODES: ReadonlySet<string> = new Set(['trustees_missing']);

/** Friendly text for a WebAuthn ceremony error (DOMException name or @simplewebauthn code). */
export function passkeyErrorMessage(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
  const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
  if (code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || name === 'InvalidStateError') {
    return 'This device already has a passkey for this account. Use it to sign in, or try another device.';
  }
  if (code === 'ERROR_CEREMONY_ABORTED' || name === 'AbortError') {
    return 'The passkey request was cancelled.';
  }
  if (name === 'NotAllowedError') {
    return 'The passkey request was cancelled or timed out. Please try again.';
  }
  if (code === 'ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT') {
    return 'This authenticator cannot verify you (PIN, fingerprint or face), which is required.';
  }
  if (code === 'ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT') {
    return 'This authenticator cannot store passkeys. Try another device or password manager.';
  }
  if (
    name === 'SecurityError' ||
    code === 'ERROR_INVALID_DOMAIN' ||
    code === 'ERROR_INVALID_RP_ID'
  ) {
    return 'Passkeys are not allowed on this address. Open the site at its normal address.';
  }
  if (name === 'NotSupportedError') return 'This browser or device does not support passkeys.';
  return null;
}

/** One sentence for any error a page can show. Server text is only shown for unknown codes. */
export function describeError(err: unknown): string {
  if (err instanceof TierNotDeployedError) return NOT_DEPLOYED_MESSAGE;
  if (err instanceof ApiError) {
    if (err.status === 429 || err.code === 'rate_limited') {
      return err.retryAfterSeconds !== null
        ? `Too many attempts. Please wait ${err.retryAfterSeconds} seconds and try again.`
        : 'Too many attempts. Please wait a few minutes and try again.';
    }
    if (SERVER_DETAIL_CODES.has(err.code)) {
      return `Not every trustee has uploaded a key yet (${err.message}).`;
    }
    const known = API_MESSAGES[err.code];
    if (known !== undefined) return known;
    if (err.status === 401) return API_MESSAGES.unauthenticated as string;
    if (err.status === 403) return API_MESSAGES.forbidden as string;
    return err.message;
  }
  const passkey = passkeyErrorMessage(err);
  if (passkey !== null) return passkey;
  if (err instanceof Error && err.message.length > 0) return err.message;
  return 'Something went wrong. Please try again.';
}

/** True when the error means the stored session is no longer valid. */
export function isSessionEnded(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

export const STATUS_LABELS: Record<ApplicationStatus, string> = {
  submitted: 'Submitted',
  rejected: 'Rejected',
  approved: 'Approved by the registrar',
  pending_federal: 'Waiting for the federal check',
  registered: 'Registered',
  pending_review: 'Under review',
};

export const STATUS_EXPLANATIONS: Record<ApplicationStatus, string> = {
  submitted: 'The application is waiting for a county registrar to check your ID in person.',
  rejected: 'The application was not accepted.',
  approved:
    'The registrar approved the application and the DMV record matched. The state has not ' +
    'confirmed it yet; this is retried automatically.',
  pending_federal:
    'The state accepted the registration and is waiting for the federal duplicate check. This is ' +
    'retried automatically.',
  registered:
    'You are registered. Your registrar gives you a one-time enrollment code to create a passkey.',
  pending_review:
    'The registration needs a human review before it can continue. No enrollment code can be ' +
    'issued until then.',
};

export const REASON_TEXT: Record<ApplicationReason, string> = {
  identity_not_verified: 'The registrar could not verify the identity in person.',
  not_eligible: 'The applicant is not eligible to register.',
  duplicate_application: 'This is a duplicate of another application.',
  other: 'Rejected by the registrar for another reason.',
  dmv_no_match: 'The details do not match the state DMV record.',
  already_registered: 'A person with this driver licence is already registered in this state.',
  same_name_and_dob:
    'Another registered voter in this state has the same name and date of birth, so a person ' +
    'must check that these are two different people.',
  cross_state_match:
    'The federal duplicate check found the same person registered in another state (or another ' +
    'registration). Both registrations are held for review.',
};

export function reasonText(reason: ApplicationReason | null): string | null {
  return reason === null ? null : REASON_TEXT[reason];
}
