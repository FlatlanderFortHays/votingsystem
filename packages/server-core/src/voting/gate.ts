// The election checks every voting route shares (DESIGN 10.3 step 1; spec 4.3, 4.5): whether this
// tier's own view of the election is OPEN and inside the manifest window, and the re-read after a
// voting write's board append (the serialisation rule).
import type { ElectionManifest, ElectionState, SignedManifest } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import { HttpError } from '../http.js';
import { readElectionHead } from '../lifecycle/store.js';

const CLOSED_OR_LATER: readonly ElectionState[] = ['CLOSED', 'TALLYING', 'CERTIFIED'];

export function notOpenYet(): HttpError {
  return new HttpError(
    503,
    'election_not_open_yet',
    'this election is not open here yet; try again shortly',
  );
}

export function electionClosed(): HttpError {
  return new HttpError(409, 'election_closed', 'voting in this election has closed');
}

export function outsideWindow(): HttpError {
  return new HttpError(409, 'outside_window', 'this is outside the voting window of the election');
}

/** The HttpError for an election this tier does not hold in an accepted state. */
export function stateRefusal(state: ElectionState | null): HttpError {
  return state !== null && CLOSED_OR_LATER.includes(state) ? electionClosed() : notOpenYet();
}

export interface OpenElection {
  electionId: string;
  manifest: ElectionManifest;
  signedManifest: SignedManifest;
}

/**
 * Step 1: this tier's election head is OPEN with a stored manifest (else 503
 * election_not_open_yet for unknown / DRAFT / KEY_CEREMONY, 409 election_closed for CLOSED or
 * later) and, unless `window` is false, `now` is inside [opensAt, closesAt) (else 409
 * outside_window).
 */
export async function requireOpenElection(
  q: Queryable,
  electionId: string,
  now: Date,
  o: { window?: boolean } = {},
): Promise<OpenElection> {
  const head = await readElectionHead(q, electionId);
  if (head === null || head.state !== 'OPEN') throw stateRefusal(head?.state ?? null);
  if (head.manifest === null) throw notOpenYet();
  const manifest = head.manifest.signed.manifest;
  if (o.window !== false) {
    const t = now.getTime();
    if (t < Date.parse(manifest.opensAt) || t >= Date.parse(manifest.closesAt)) {
      throw outsideWindow();
    }
  }
  return { electionId, manifest, signedManifest: head.manifest.signed };
}

/**
 * The serialisation rule (spec 4.3): called right AFTER the transaction's board append, which
 * queued behind any lifecycle apply on board_head, so a CLOSED applied meanwhile is visible here.
 * Throws (the caller's transaction rolls back) unless the state is one of `accepted`.
 */
export async function requireStateAfterAppend(
  client: PoolClient,
  electionId: string,
  accepted: readonly ElectionState[] = ['OPEN'],
): Promise<void> {
  const { rows } = await client.query<{ state: ElectionState }>(
    'SELECT state FROM election_state WHERE election_id = $1',
    [electionId],
  );
  const state = rows[0]?.state ?? null;
  if (state === null || !accepted.includes(state)) throw stateRefusal(state);
}

/** A pg error turned into one that carries no detail (a detail can quote a key or an alias). */
export function scrubbedError(error: unknown): Error {
  if (error instanceof HttpError) return error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code: unknown }).code
      : undefined;
  if (typeof code === 'string') return new Error(`voting: ${code}`);
  return new Error(`voting: ${error instanceof Error ? error.name : 'error'}`);
}
