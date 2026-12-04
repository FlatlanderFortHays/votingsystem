// The website's adapters around @vs/voting-client (DESIGN 10.4; Phase 4b): where the voting client
// sends each tier's requests (the same base URLs as every other tier call of this build), the RP ID
// the voting passkey belongs to, plain words for every voting error, and the three confirmation
// line labels. Pure: no DOM, no Vite and nothing stored, so web/test covers it under plain Node.
import type { JurisdictionsConfig } from '@vs/shared';
import {
  AbortedError,
  ManifestRefusedError,
  TierCallError,
  type FetchLike,
  type TierRole,
  type VotingClientEnv,
} from '@vs/voting-client';
import { countyName, stateNameOfCounty, tierBaseUrl, type ApiTarget } from './tiers.js';

/**
 * The voting client's environment for this page: tier URLs from tierBaseUrl (the Vite proxy in
 * dev, the API origin in production, else each tier's publicUrl; TierNotDeployedError when none),
 * the pinned keys from `cfg`, ballot randomness from the default crypto generator.
 */
export function votingEnv(
  cfg: JurisdictionsConfig,
  target: ApiTarget,
  fetchFn?: FetchLike,
): VotingClientEnv {
  return {
    cfg,
    tierUrl: (tierId) => tierBaseUrl(cfg, tierId, target),
    fetch: fetchFn ?? ((url, init) => globalThis.fetch(url, init)),
  };
}

/** The RP ID the voting passkey is created and used for (the same one as the sign-in passkey). */
export function webRpId(cfg: JurisdictionsConfig, target: ApiTarget): string {
  return target.mode === 'dev' ? cfg.web.dev.rpId : cfg.web.production.rpId;
}

/** Every error code a voting route can answer (spec 4.5-4.9), in plain words. */
export const VOTING_MESSAGES: Readonly<Record<string, string>> = {
  // shared by every route
  rate_limited: 'Too many attempts. Please wait a few minutes and try again.',
  bad_request: 'The server did not accept the request.',
  unauthenticated: 'You are not signed in, or your session has ended. Please sign in again.',
  session_expired: 'Your session has expired. Please sign in again.',
  storage_full:
    'The demo server is low on storage, so it accepts no changes until the operator resets it. ' +
    'Reading still works.',
  not_found: 'This database has no record of it.',
  // the election and the voting window
  election_not_open_yet:
    'This tier has not opened the election yet (it may still be catching up with federal). ' +
    'It is retried automatically.',
  election_closed: 'Voting in this election has closed.',
  outside_window: 'The voting window of this election is not open right now.',
  county_not_in_scope: 'This tier does not hold ballots for this county.',
  // GET /me/ballot and the voting passkey (county)
  not_registered:
    "You are not registered for this election's year (yet), so you cannot vote in it. Register " +
    'for its year in the voting wizard; your passkey keeps working.',
  no_alias: 'Your county has no ballot alias for you yet. Reload the ballot page and try again.',
  voting_key_limit:
    'You have already created the most voting passkeys allowed for this election (10).',
  challenge_invalid: 'The passkey request expired or was already used. Please start again.',
  registration_failed:
    'The voting passkey could not be verified. Make sure you are on the right site and that your ' +
    'device asks for your PIN, fingerprint or face.',
  credential_exists:
    'This passkey is already in use (as your sign-in passkey or for another election). Create a ' +
    'new one for this election.',
  roster_not_stored:
    'Your voting passkey is stored at your county; the state or federal database has not stored ' +
    'it yet. It is retried automatically.',
  voting_key_not_ready:
    'Your voting passkey is not stored at the state and federal databases yet. Try again in a ' +
    'moment.',
  // casting (POST /ballots at every tier)
  not_in_roster: 'This tier has no voting passkey for your ballot alias yet.',
  credential_not_active:
    'This voting passkey is no longer active for your ballot alias (it was replaced). Use your ' +
    'newest voting passkey, or create a new one.',
  tc_mismatch: 'The tracking code does not match the encrypted ballot.',
  assertion_invalid: 'The voting passkey signature on this ballot did not verify.',
  wrong_style: 'The ballot does not have the contests and options of your county.',
  ballot_encoding: 'The encrypted ballot is not encoded correctly.',
  proof_invalid: 'A proof on the encrypted ballot did not verify.',
  equivocation:
    'A different ballot with the same ballot number is already stored. This was recorded as an ' +
    'alert.',
  spoiled: 'This ballot was audited (spoiled), so it can never be cast. Encrypt your choice again.',
  duplicate_tc: 'This exact encrypted ballot is already stored under another ballot.',
  out_of_order:
    'This ballot number is out of order: an earlier ballot of yours is missing at this tier.',
  revote_limit: 'You have changed your vote the most times this demo allows.',
  stored_ballot_invalid:
    "This database's stored copy of your earlier ballot no longer matches its tracking code. " +
    'This was recorded as an alert; please tell an election official.',
  // audit, Check my vote, mismatch reports
  already_cast: 'This ballot was already cast, so it cannot be spoiled.',
  evidence_invalid: 'The reported confirmation is not validly signed by one of the other tiers.',
  not_verifiable:
    'The tier cannot verify the mismatch: it does not hold a different ballot for this number.',
  // tier to tier (shown only if something goes very wrong)
  bad_tier_signature: 'The request was not signed by a tier.',
  county_mismatch: 'The roster entry names another county.',
  entry_invalid: 'The roster entry does not verify.',
  alias_conflict: 'This alias is already listed under another county.',
  credential_conflict: 'This voting passkey is already listed for another alias.',
  // the client's own codes
  network_error: 'The server could not be reached.',
  timeout: 'The server did not answer in time.',
  bad_response: 'The server sent an unexpected response.',
  client_error: 'The request could not be sent from this page.',
};

/** Why the ballot could not be trusted (ManifestRefusedError), in plain words. */
export const MANIFEST_REFUSED_TEXT: Readonly<Record<ManifestRefusedError['reason'], string>> = {
  county_manifest_refused:
    "Your county's copy of the election manifest did not verify against the federal key built " +
    'into this site, so this page will not encrypt a ballot.',
  federal_manifest_refused:
    "Federal's election manifest or its signed lifecycle records did not verify against the " +
    'federal key built into this site, so this page will not encrypt a ballot.',
  manifest_differs:
    'Your county holds a different manifest from the one federal published, so this page will ' +
    'not encrypt a ballot.',
  not_open: "Federal's verified records say this election is not open.",
};

function waitWords(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 120) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return `about ${Math.ceil(seconds / 60)} minutes`;
}

/** One sentence for an error of the voting client; never a body, an alias or a tracking code. */
export function votingErrorText(err: unknown): string {
  if (err instanceof ManifestRefusedError) return MANIFEST_REFUSED_TEXT[err.reason];
  if (err instanceof AbortedError) return 'Cancelled.';
  if (err instanceof TierCallError) {
    if (err.status === 429 || err.code === 'rate_limited') {
      return err.retryAfterMs !== null && err.retryAfterMs > 0
        ? `Too many attempts. Please wait ${waitWords(err.retryAfterMs)} and try again.`
        : (VOTING_MESSAGES.rate_limited as string);
    }
    const known = VOTING_MESSAGES[err.code];
    if (known !== undefined) return known;
    switch (err.kind) {
      case 'network':
        return VOTING_MESSAGES.network_error as string;
      case 'timeout':
        return VOTING_MESSAGES.timeout as string;
      case 'bad_response':
        return VOTING_MESSAGES.bad_response as string;
      case 'http':
        if (err.status === 401) return VOTING_MESSAGES.unauthenticated as string;
        if (err.status === 403) return 'This tier refused the request.';
        if (err.status !== null && err.status >= 500) {
          return `The server had a problem (HTTP ${err.status}).`;
        }
        return `The server refused the request (HTTP ${String(err.status)}).`;
    }
  }
  if (err instanceof Error && err.message.length > 0) return err.message;
  return 'Something went wrong. Please try again.';
}

/** The three confirmation lines' names: county, its state, federal. */
export function tierLineLabels(
  cfg: JurisdictionsConfig,
  countyId: string,
): Record<TierRole, string> {
  return {
    county: `County Vote (${countyName(cfg, countyId)})`,
    state: `State Vote (${stateNameOfCounty(cfg, countyId)})`,
    federal: 'Federal Vote',
  };
}

/**
 * True when the passkey prompt ended with NotAllowedError: the user cancelled, it timed out, or
 * this device has no voting passkey for the alias (a new browser or device). The ballot page then
 * offers "Try again" and "Create a new voting passkey".
 */
export function isPasskeyNotAllowed(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name: unknown }).name === 'NotAllowedError'
  );
}
