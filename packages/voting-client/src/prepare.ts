// Encrypting the ballot in the page (DESIGN 8.4), the cast request (10.2) and the Benaloh audit
// (8.5). The choices and the ballot randomness live only in memory: nothing here stores anything.
import {
  auditBallot,
  b64uToBytes,
  BallotError,
  bytesToB64u,
  computeCastChallenge,
  decodeNonIdentityPoint,
  encryptBallot,
  formatTrackingCode,
} from '@vs/crypto';
import {
  CastRequestSchema,
  type BallotSecretsWire,
  type CastRequestWire,
  type EncryptedBallotWire,
  type WebAuthnAssertionWire,
} from '@vs/shared';
import type { BallotContext } from './context.js';

/** contestId -> optionId (every contest of the ballot style picks exactly one option). */
export type Choices = Readonly<Record<string, string>>;

export interface PreparedBallot {
  electionId: string;
  countyId: string;
  alias: string;
  seq: number;
  ballot: EncryptedBallotWire;
  tc: string; // base64url of computeTrackingCode(ballot)
  trackingCode: string; // formatTrackingCode: 13 groups of 4
  choices: Choices; // memory only
  /** One contest: the option label ("Team A"); several: "Title: Label; Title: Label". */
  choiceLabel: string;
  /** SECRET randomness: memory only; only auditPrepared reads it. */
  secrets: BallotSecretsWire;
}

function checkChoices(ctx: BallotContext, choices: Choices): void {
  const contestIds = new Set(ctx.contests.map((c) => c.contestId));
  for (const key of Object.keys(choices)) {
    if (!contestIds.has(key)) throw new BallotError(`choice for unknown contest ${key}`);
  }
  for (const contest of ctx.contests) {
    if (!Object.hasOwn(choices, contest.contestId)) {
      throw new BallotError(`no choice for contest ${contest.contestId}`);
    }
    const optionId = choices[contest.contestId];
    if (typeof optionId !== 'string' || !contest.options.some((o) => o.optionId === optionId)) {
      throw new BallotError(`contest ${contest.contestId}: unknown option`);
    }
  }
}

/** The label line of a set of choices (see PreparedBallot.choiceLabel). */
export function choiceLabelFor(ctx: BallotContext, choices: Choices): string {
  const label = (contestId: string): string => {
    const contest = ctx.contests.find((c) => c.contestId === contestId);
    const optionId = choices[contestId];
    return contest?.options.find((o) => o.optionId === optionId)?.label ?? String(optionId);
  };
  if (ctx.contests.length === 1) return label(ctx.contests[0]!.contestId);
  return ctx.contests.map((c) => `${c.title}: ${label(c.contestId)}`).join('; ');
}

/**
 * Encrypts `choices` for ballot `seq` with the verified joint key. Throws BallotError for a
 * missing or unknown contest or option. `rng` defaults to @vs/crypto randomBytes.
 */
export function prepareBallot(
  ctx: BallotContext,
  i: { seq: number; choices: Choices; rng?: (n: number) => Uint8Array },
): PreparedBallot {
  checkChoices(ctx, i.choices);
  const choices: Record<string, string> = {};
  for (const contest of ctx.contests) choices[contest.contestId] = i.choices[contest.contestId]!;
  const encrypted = encryptBallot({
    electionId: ctx.electionId,
    jointKey: decodeNonIdentityPoint(ctx.jointKey),
    alias: ctx.alias,
    style: ctx.style,
    choices: Object.fromEntries(Object.entries(choices).map(([k, v]) => [k, [v]])),
    ...(i.rng !== undefined ? { rng: i.rng } : {}),
  });
  return {
    electionId: ctx.electionId,
    countyId: ctx.countyId,
    alias: ctx.alias,
    seq: i.seq,
    ballot: encrypted.ballot,
    tc: bytesToB64u(encrypted.trackingCode),
    trackingCode: formatTrackingCode(encrypted.trackingCode),
    choices: Object.freeze(choices),
    choiceLabel: choiceLabelFor(ctx, choices),
    secrets: encrypted.secrets,
  };
}

/** The 32 bytes the voting passkey signs (DESIGN 10.2). */
export function castChallengeFor(p: PreparedBallot): Uint8Array {
  return computeCastChallenge({
    electionId: p.electionId,
    alias: p.alias,
    seq: p.seq,
    tc: b64uToBytes(p.tc, 32),
  });
}

export type WebAuthnAssertion = WebAuthnAssertionWire;

/** Signs the cast challenge with the voting passkey (the browser: navigator.credentials.get). */
export type AssertionSigner = (i: {
  challenge: Uint8Array;
  rpId: string;
  allowCredentialIds: readonly string[];
}) => Promise<WebAuthnAssertion>;

/** The request sent identically to all three tiers; validated with CastRequestSchema. */
export function buildCastRequest(p: PreparedBallot, a: WebAuthnAssertion): CastRequestWire {
  const parsed = CastRequestSchema.safeParse({
    electionId: p.electionId,
    countyId: p.countyId,
    alias: p.alias,
    seq: p.seq,
    ballot: p.ballot,
    tc: p.tc,
    webauthn: {
      credentialId: a.credentialId,
      authenticatorData: a.authenticatorData,
      clientDataJSON: a.clientDataJSON,
      signature: a.signature,
    },
  });
  if (!parsed.success) throw new BallotError('the cast request is not valid');
  return parsed.data;
}

export interface AuditOutcome {
  /** auditBallot ok AND its tc equals p.tc AND its choices equal p.choices. */
  ok: boolean;
  /** The auditBallot failure reason, or 'tc_differs' | 'choice_differs'. */
  reason: string | null;
  trackingCode: string;
  contests: {
    contestId: string;
    title: string;
    chosenLabel: string | null;
    options: { optionId: string; label: string; m: 0 | 1 }[];
  }[];
}

/**
 * The Benaloh audit (DESIGN 8.5): reveal the randomness, recompute every ciphertext and check the
 * tracking code and the choices. Never throws. The ballot must be spoiled afterwards.
 */
export function auditPrepared(ctx: BallotContext, p: PreparedBallot): AuditOutcome {
  const contests: AuditOutcome['contests'] = ctx.contests.map((contest) => {
    const secret = p.secrets.contests.find((c) => c.contestId === contest.contestId);
    const options = contest.options.map((o) => {
      const m: 0 | 1 = secret?.selections.find((s) => s.optionId === o.optionId)?.m === 1 ? 1 : 0;
      return { optionId: o.optionId, label: o.label, m };
    });
    const chosen = options.filter((o) => o.m === 1);
    return {
      contestId: contest.contestId,
      title: contest.title,
      chosenLabel: chosen.length === 1 ? chosen[0]!.label : null,
      options,
    };
  });
  const outcome = (ok: boolean, reason: string | null): AuditOutcome => ({
    ok,
    reason,
    trackingCode: p.trackingCode,
    contests,
  });
  let result: ReturnType<typeof auditBallot>;
  try {
    result = auditBallot(p.ballot, p.secrets, {
      electionId: ctx.electionId,
      jointKey: decodeNonIdentityPoint(ctx.jointKey),
      style: ctx.style,
    });
  } catch {
    return outcome(false, 'encoding');
  }
  if (!result.ok) return outcome(false, result.reason);
  if (bytesToB64u(result.trackingCode) !== p.tc) return outcome(false, 'tc_differs');
  for (const contest of ctx.contests) {
    const got = result.choices[contest.contestId];
    if (got === undefined || got.length !== 1 || got[0] !== p.choices[contest.contestId]) {
      return outcome(false, 'choice_differs');
    }
  }
  if (Object.keys(result.choices).length !== ctx.contests.length) {
    return outcome(false, 'choice_differs');
  }
  return outcome(true, null);
}
