// Close voting (DESIGN 7, 20; Phase 4b spec 6.3): the simulator, as the federal election admin,
// closes the simulator election the request names (Phase 5a; else the newest OPEN one) through
// federal's admin API (`POST /elections/:id/close {confirm: true}`, sent once), then watches every
// state and county follow: a follower counts as closed when it reports CLOSED or later and the
// federal record it applied verifies against the pinned federal key. A follower that is still
// behind when followTimeoutMs runs out is not a failure (the follow loop catches up); the result
// says how many followed. Each county, applying CLOSED, deletes every alias-to-voter link of the
// election (THREAT_MODEL S24).
import { manifestExpectations, verifyElectionRecordSignature } from '@vs/crypto/election';
import {
  ElectionDetailSchema,
  listTiers,
  TierElectionStatusSchema,
  type ElectionState,
  type SimCloseResult,
} from '@vs/shared';
import type { SimContext } from './context.js';
import { SimJobError, sleep, throwIfAborted } from './errors.js';
import type { JobControl } from './jobs.js';
import { runSetup } from './setup.js';
import { TierError } from './tiers.js';
import { findOpenElection } from './vote.js';

const CLOSED_OR_LATER: ReadonlySet<ElectionState> = new Set(['CLOSED', 'TALLYING', 'CERTIFIED']);
const STEPS = 4;

/** Whether one follower's status shows it applied a verified CLOSED-or-later federal record. */
export function followerClosed(
  tierId: string,
  electionId: string,
  status: unknown,
  federalPublicKey: string,
): boolean {
  const parsed = TierElectionStatusSchema.safeParse(status);
  if (!parsed.success) return false;
  const s = parsed.data;
  if (s.tier !== tierId || s.electionId !== electionId) return false;
  if (s.state === null || !CLOSED_OR_LATER.has(s.state) || s.lastRecord === null) return false;
  const sig = verifyElectionRecordSignature(s.lastRecord, federalPublicKey);
  return sig.ok && sig.record.electionId === electionId && CLOSED_OR_LATER.has(sig.record.to);
}

export async function runClose(
  sim: SimContext,
  control: JobControl,
  request: { electionId?: string } = {},
): Promise<SimCloseResult> {
  const signal = control.signal;
  let step = 0;
  const advance = (text: string): void => {
    step += 1;
    control.progress({ step: text, done: step - 1, total: STEPS });
  };

  advance('Signing in as the federal election admin');
  await runSetup(sim, control, { admin: true, registrars: false });
  control.progress({ done: step, total: STEPS });
  const admin = sim.admin;
  if (admin === null) throw new SimJobError('setup_failed', 'no federal admin session');

  advance('Finding the open election');
  const election = await findOpenElection(sim, signal, request.electionId);
  const electionId = election.file.electionId;
  control.election(electionId);

  throwIfAborted(signal);
  advance('Closing the election');
  await admin.call(
    {
      method: 'POST',
      path: `/elections/${electionId}/close`,
      body: { confirm: true },
      schema: ElectionDetailSchema,
      once: true,
    },
    signal,
  );
  sim.log('info', 'election closed', { electionId });

  advance('Waiting for the states and counties to close');
  const followers = listTiers(sim.cfg).filter((t) => t.kind !== 'federal');
  const federalPublicKey = manifestExpectations(sim.cfg, electionId).federalPublicKey;
  const closed = new Set<string>();
  const deadline = Date.now() + sim.followTimeoutMs;
  for (;;) {
    throwIfAborted(signal);
    await Promise.all(
      followers
        .filter((t) => !closed.has(t.id))
        .map(async (t) => {
          try {
            const status = await sim.client.call(
              t.id,
              {
                method: 'GET',
                path: `/election-status/${electionId}`,
                schema: TierElectionStatusSchema,
              },
              signal,
            );
            if (followerClosed(t.id, electionId, status, federalPublicKey)) closed.add(t.id);
          } catch (error) {
            if (!(error instanceof TierError)) throw error;
            // unreachable or not synced yet: asked again
          }
        }),
    );
    control.progress({
      step: `Waiting for the states and counties to close (${closed.size} of ${followers.length})`,
    });
    if (closed.size === followers.length || Date.now() >= deadline) break;
    await sleep(sim.pollIntervalMs, signal);
  }
  control.progress({ done: STEPS, total: STEPS });
  sim.log('info', 'election closed at the followers', {
    electionId,
    followersClosed: closed.size,
    followers: followers.length,
  });
  return {
    kind: 'close',
    electionId,
    followers: { closed: closed.size, total: followers.length },
  };
}
