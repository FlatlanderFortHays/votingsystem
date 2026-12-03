// POST /alerts/mismatch (DESIGN 10.4; spec 4.7, deviation 4): a voter's browser reports that one
// of the county's three tiers answered a cast with a confirmation that does not match. Recorded
// only when it is provable: the evidence is validly signed by one of the county's OTHER two tiers
// (checked against that tier's PINNED key), it is about the SAME ballot (election, county, alias
// and ballot number all equal the claim), and it names another tracking code than the one this
// tier itself holds for that ballot. Signed confirmations are public (GET /ballots/:tc), so a
// genuine confirmation of any OTHER ballot proves nothing about this cast and is refused
// (not_verifiable); a false accusation therefore needs a forged signature (THREAT_MODEL S34).
// What the alert proves is that two tiers hold different ballots under one (alias, seq): either
// the peer lied, or the voter's key signed two ballots and sent them to different tiers (voter
// equivocation across tiers). It records the disagreement; it does not by itself blame the peer.
import { verifyConfirmationSignature } from '@vs/crypto/ledger';
import {
  findTier,
  stateOfCounty,
  type MismatchReportRequest,
  type MismatchReportResponse,
} from '@vs/shared';
import { recordAlert } from '../alerts.js';
import type { TierContext } from '../extension.js';
import { HttpError } from '../http.js';
import { storedTcFor } from './intake.js';

const evidenceInvalid = (): HttpError =>
  new HttpError(
    400,
    'evidence_invalid',
    "the reported confirmation is not validly signed by another of the county's tiers",
  );

export interface MismatchOutcome {
  created: boolean;
  response: MismatchReportResponse;
}

export async function reportMismatch(
  ctx: TierContext,
  report: MismatchReportRequest,
): Promise<MismatchOutcome> {
  const { claim, reported } = report;
  if (!ctx.tier.scope.includes(claim.countyId)) {
    throw new HttpError(404, 'county_not_in_scope', `${ctx.tier.id} does not hold this county`);
  }
  const cfg = ctx.jurisdictions;
  const accused = reported.confirmation.tier;
  const countyTiers = [claim.countyId, stateOfCounty(cfg, claim.countyId), cfg.federal.id];
  if (accused === ctx.tier.id || !countyTiers.includes(accused)) throw evidenceInvalid();
  const pinned = findTier(cfg, accused)?.publicKey ?? null;
  if (pinned === null) throw evidenceInvalid();
  if (!verifyConfirmationSignature(reported.confirmation, reported.signature, pinned)) {
    throw evidenceInvalid();
  }
  const held = await storedTcFor(ctx, claim);
  const c = reported.confirmation;
  const sameBallot =
    c.electionId === claim.electionId &&
    c.countyId === claim.countyId &&
    c.alias === claim.alias &&
    c.seq === claim.seq;
  if (held === null || held !== claim.tc || !sameBallot || c.tc === held) {
    throw new HttpError(
      409,
      'not_verifiable',
      'this tier cannot confirm the reported mismatch from the ballots it holds',
    );
  }
  const result = await recordAlert(ctx.pool, ctx.board, {
    kind: 'confirmation_mismatch',
    electionId: claim.electionId,
    countyId: claim.countyId,
    observer: ctx.tier.id,
    detectedAt: ctx.now().toISOString(),
    peer: accused,
    alias: claim.alias,
    seq: claim.seq,
    tcCast: held,
    confirmation: reported,
  });
  return {
    created: result.created,
    response: {
      tier: ctx.tier.id,
      recorded: result.created,
      alertId: result.id,
      boardSeq: result.boardSeq,
    },
  };
}
