// Human-readable text for errors, application statuses and reasons. Pure (no DOM, no Vite).
import type { ApplicationReason, ApplicationStatus } from '@vs/shared';
import { ManifestRefusedError, TierCallError } from '@vs/voting-client';
import { ApiError } from './api.js';
import { NOT_DEPLOYED_MESSAGE, TierNotDeployedError } from './tiers.js';
import { votingErrorText } from './voting.js';

const API_MESSAGES: Record<string, string> = {
  network_error: 'The server could not be reached. Check that the tier servers are running.',
  bad_response: 'The server sent an unexpected response.',
  bad_request: 'The server did not accept the request. Check the form and try again.',
  wrong_county: 'This application was sent to the wrong county.',
  invalid_code:
    'This enrollment code is not valid. It may be mistyped, already used, replaced by a newer ' +
    'code, expired (a code from a letter lasts 14 days, one from the office 15 minutes) or ' +
    'cancelled after 5 wrong passphrases. Ask your county registrar for a new one.',
  // the enrollment passphrase (DESIGN 6)
  passphrase_mismatch: 'That passphrase does not match this code.',
  passphrase_required: 'This code needs the passphrase chosen when registering.',
  passphrase_challenge_invalid:
    "The county's one-time challenge expired or was already used. Please try again.",
  long_code_not_accepted:
    'This page is out of date for this registration. Reload the page and try again.',
  invalid_passphrase_key:
    'The county could not use the passphrase key this page made. Reload the page and try again.',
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
  // hosted demo bounds (hosting spec 3.5, 3.6)
  election_limit:
    'This demo already holds the most elections it allows (elections made on the Election admin ' +
    'page have a smaller share; the simulated elections keep their own). The operator can reset ' +
    'the demo.',
  reserved_election_id:
    'Election ids starting with "sim-" belong to the simulator on this demo. Choose another id.',
  application_limit:
    'This demo county already holds the most applications it allows. The operator can reset ' +
    'the demo.',
  // the simulator (test controls; hosting spec 4.7)
  job_running:
    'The simulator is already running a job (perhaps started by someone else). Wait for it to ' +
    'finish.',
  forbidden_origin:
    "The simulator only accepts requests from this demo's own website (locally " +
    'http://localhost:5173).',
  forbidden_host:
    "The simulator refused this request. Open this demo's own website (locally " +
    'http://localhost:5173).',
  cors_forbidden: "The simulator only accepts requests from this demo's own website.",
  client_ip_required:
    "The request did not arrive through the demo's front door, so it was refused. Reload the " +
    'page and try again.',
  unknown_county: 'The simulator does not know this county. Reload the page.',
  grant_limit:
    'This demo has handed out all the registrar and admin accounts it allows. The operator can ' +
    'reset the demo.',
  grants_unavailable: 'This simulator cannot create registrar or admin accounts.',
  tier_unavailable:
    'The county server could not be reached to check your application. Try again in a moment.',
  // Phase 5a: registration per year, the demo year, editable elections
  year_not_current:
    'This server has not reached the new year yet (it picks up "Start next year" within a few ' +
    'seconds). Try again in a moment.',
  registration_year_passed:
    'That registration year has ended: the demo moved on to a new year. Register for the new year.',
  no_registration:
    'No registration of this county for this year matches these details. Check them, or register ' +
    'for this year first.',
  held_for_review:
    'This registration is held for review, so the simulated registrar cannot recover its passkey.',
  not_submitted: 'This application was already decided. Start again.',
  not_ready:
    'The simulated registrar is not signed in to this county yet. Try again in a minute, or ask ' +
    'a county registrar.',
  year_changed: 'The demo moved to another year while this ran. Press the button again.',
  demo_year_disabled: 'Start next year is a demo feature and is off on this server.',
  demo_year_not_next:
    'The demo is already in another year (someone else may have pressed Start next year). Refresh ' +
    'and try again.',
  demo_year_limit: 'The demo cannot move more than five years past the calendar year.',
  election_open: 'Close the open election first.',
  election_year_passed: 'This election belongs to a year that has ended, so it can no longer open.',
  unknown_option_label: 'One of the team names is for an option that is not on this ballot.',
  duplicate_label: 'Two teams have the same name. Every team needs its own name.',
  invalid_labels: "The team names no longer fit the site's ballot template. Create a new election.",
  no_open_election: 'There is no open simulator election to do this in.',
  // the hosted demo's front proxy (hosting spec 2.5)
  method_not_allowed: 'The server does not accept this kind of request.',
  payload_too_large: 'The request was too large.',
  expectation_failed: 'The server refused the request.',
  upstream_unavailable: 'The demo server behind the website is not answering. Try again soon.',
  upstream_timeout: 'The demo server took too long to answer. Try again in a moment.',
  sim_unavailable:
    'The demo runs without its simulator right now, so the simulated elections and the simulated ' +
    'registrar are off.',
  busy: 'The demo server is busy. Try again in a moment.',
  request_timeout: 'The request took too long to arrive. Check your connection and try again.',
  storage_full:
    'The demo server is low on storage, so it accepts no changes until the operator resets it. ' +
    'Reading still works.',
  // Phase 5b: the count (federal admin routes)
  invalid_share:
    'Federal refused this decryption share upload: a share has no valid proof, so it would ' +
    'change the count. Nothing of it was stored, and the refusal is in the audit trail.',
  shares_incomplete:
    'This shares file does not cover exactly the count basis: a share is missing, extra or ' +
    'repeated. Nothing was stored.',
  shares_exist:
    'This trustee has already uploaded different decryption shares. Shares cannot be replaced.',
  basis_mismatch:
    'This shares file was made for another count basis. Run npm run trustee:decrypt again.',
  no_shares_needed: 'No county has ballots in the count basis, so no decryption shares are needed.',
  results_missing: 'Not every database has published its results yet. Try again in a few seconds.',
  results_mismatch:
    "A database that agrees with the count basis published other numbers than federal's count, " +
    'so the election cannot be certified.',
  basis_refused:
    "A database refused federal's count basis when it re-checked it against its own data.",
  shares_missing: 'Not every trustee has uploaded decryption shares yet.',
  snapshot_changed: "Federal's own database changed while the count took its look. Try again.",
  followers_closing:
    'Some states or counties have not applied Close voting yet. Try again in a few seconds.',
  count_too_large: 'This election has too many totals to count in one basis.',
  election_not_closed: 'The totals are public only after the election closed.',
  // Phase 5b: the simulator's Count and Simulate cheating
  shares_unavailable:
    "This election can no longer be counted here: its trustees' key files are gone.",
  cheat_unavailable:
    'Simulated cheating is off on this server (it runs only in npm run demo and npm run host).',
  cheat_limit: 'This election already has 10 simulated cheats, the limit.',
  unknown_option: "That team is not on this election's ballot. Reload the page.",
  cheat_too_late:
    'The count has started, so cheating is no longer possible (only before the count).',
  cheat_failed: 'The simulated cheat could not write into the database.',
  not_closed: 'Close voting first.',
  basis_equivocation:
    'Two databases hold different count bases signed by federal: federal equivocated. The count ' +
    'stops here.',
  count_unconfirmed:
    'Not every database that agrees with the count basis confirmed it in time. Press Count again.',
  trustee_decrypt_failed: 'A trustee could not compute their decryption shares.',
  lie_accepted:
    'Federal accepted a false decryption share. This must never happen: the count is not ' +
    'trustworthy.',
};

/** Codes whose server message names the county, tier or trustee: shown after the fixed text. */
const SERVER_SUFFIX_CODES: ReadonlySet<string> = new Set([
  'invalid_share',
  'shares_incomplete',
  'results_missing',
  'results_mismatch',
  'basis_refused',
  'shares_missing',
  'shares_unavailable',
  'cheat_failed',
  'basis_equivocation',
  'count_unconfirmed',
  'trustee_decrypt_failed',
]);

/** "42 seconds", "1 minute", "about 59 minutes" (retry-after is in whole seconds). */
export function waitText(seconds: number): string {
  if (seconds < 120) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.ceil(seconds / 60);
  return `about ${minutes} minutes`;
}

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
  if (err instanceof TierCallError || err instanceof ManifestRefusedError) {
    return votingErrorText(err);
  }
  if (err instanceof ApiError) {
    if (err.status === 429 || err.code === 'rate_limited') {
      return err.retryAfterSeconds !== null
        ? `Too many attempts. Please wait ${waitText(err.retryAfterSeconds)} and try again.`
        : 'Too many attempts. Please wait a few minutes and try again.';
    }
    if (SERVER_DETAIL_CODES.has(err.code)) {
      return `Not every trustee has uploaded a key yet (${err.message}).`;
    }
    const known = API_MESSAGES[err.code];
    if (
      known !== undefined &&
      SERVER_SUFFIX_CODES.has(err.code) &&
      err.message.length > 0 &&
      !err.message.startsWith('The server answered with HTTP')
    ) {
      return `${known} (${err.message})`;
    }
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
  registered: 'You are registered. A one-time enrollment code lets you create a passkey.',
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
  registration_year_passed:
    'The registration year ended before this application was decided: register for the new year.',
};

export function reasonText(reason: ApplicationReason | null): string | null {
  return reason === null ? null : REASON_TEXT[reason];
}

/**
 * What the applicant can do next, where the reason alone would look like a bug (review F3): every
 * visitor of the shared demo draws from the same sample identities, so a sample may already have
 * been registered by someone else.
 */
export function reasonHint(reason: ApplicationReason | null): string | null {
  if (reason !== 'already_registered') return null;
  return (
    'If you used a sample identity: everyone using this demo shares the same samples, so ' +
    'someone (perhaps you, earlier) has already registered this one. Pick another sample and ' +
    'apply again.'
  );
}
