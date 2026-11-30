// Whole-ballot encryption, verification and Benaloh audit (DESIGN 8.3–8.5).
import { computeTrackingCode } from '../ledger/index.js';
import { encryptExp, type Ciphertext } from './elgamal.js';
import { BallotError } from './errors.js';
import {
  BASE_POINT,
  decodePoint,
  decodeScalar,
  encodePoint,
  encodeScalar,
  IDENTITY_POINT,
  mul,
  mulBase,
  randomScalar,
  scalarAdd,
  type RistrettoPoint,
  type Scalar,
} from './group.js';
import {
  proveContestSum,
  proveZeroOne,
  verifyContestSum,
  verifyZeroOne,
  type ProofContext,
} from './proofs.js';
import type {
  BallotSecretsJson,
  BallotStyleSpec,
  ContestSecretJson,
  EncryptedBallotJson,
  EncryptedContestJson,
  EncryptedSelectionJson,
  Rng,
  SelectionSecretJson,
} from './types.js';

export interface EncryptBallotInput {
  electionId: string;
  jointKey: RistrettoPoint;
  alias: string;
  style: BallotStyleSpec;
  // contestId -> exactly `selections` distinct optionIds from that contest
  choices: Readonly<Record<string, readonly string[]>>;
  rng?: Rng;
}

export interface EncryptedBallotResult {
  ballot: EncryptedBallotJson;
  secrets: BallotSecretsJson;
  trackingCode: Uint8Array;
}

function assertStyle(style: BallotStyleSpec): void {
  const contestIds = new Set<string>();
  for (const contest of style.contests) {
    if (contestIds.has(contest.contestId)) {
      throw new BallotError(`style lists contest ${contest.contestId} twice`);
    }
    contestIds.add(contest.contestId);
    if (new Set(contest.options).size !== contest.options.length) {
      throw new BallotError(`contest ${contest.contestId} lists an option twice`);
    }
    if (
      !Number.isSafeInteger(contest.selections) ||
      contest.selections < 1 ||
      contest.selections > contest.options.length
    ) {
      throw new BallotError(`contest ${contest.contestId} has an invalid selection count`);
    }
  }
}

function assertChoices(style: BallotStyleSpec, choices: EncryptBallotInput['choices']): void {
  const styleIds = new Set(style.contests.map((c) => c.contestId));
  for (const key of Object.keys(choices)) {
    if (!styleIds.has(key)) throw new BallotError(`choice for unknown contest ${key}`);
  }
  for (const contest of style.contests) {
    if (!Object.hasOwn(choices, contest.contestId)) {
      throw new BallotError(`no choice for contest ${contest.contestId}`);
    }
    const picked = choices[contest.contestId];
    if (!Array.isArray(picked))
      throw new BallotError(`choice for ${contest.contestId} is not a list`);
    if (new Set(picked).size !== picked.length) {
      throw new BallotError(`contest ${contest.contestId}: an option is chosen twice`);
    }
    if (picked.length !== contest.selections) {
      throw new BallotError(
        `contest ${contest.contestId}: expected ${contest.selections} choice(s), got ${picked.length}`,
      );
    }
    for (const optionId of picked) {
      if (!contest.options.includes(optionId)) {
        throw new BallotError(`contest ${contest.contestId}: unknown option ${String(optionId)}`);
      }
    }
  }
}

export function encryptBallot(input: EncryptBallotInput): EncryptedBallotResult {
  const { electionId, jointKey, alias, style, choices, rng } = input;
  if (jointKey.is0()) throw new BallotError('joint key is the identity');
  assertStyle(style);
  assertChoices(style, choices);
  const ctx: ProofContext = { electionId, jointKey };
  const contests: EncryptedContestJson[] = [];
  const secretContests: ContestSecretJson[] = [];
  for (const contest of style.contests) {
    const picked = new Set(choices[contest.contestId]);
    const selections: EncryptedSelectionJson[] = [];
    const secretSelections: SelectionSecretJson[] = [];
    const cts: Ciphertext[] = [];
    let rSum: Scalar = 0n;
    for (const optionId of contest.options) {
      const m: 0 | 1 = picked.has(optionId) ? 1 : 0;
      const r = randomScalar(rng);
      const ct = encryptExp(jointKey, m, r);
      const bind = { countyId: style.countyId, alias, contestId: contest.contestId, optionId };
      selections.push({
        optionId,
        alpha: encodePoint(ct.alpha),
        beta: encodePoint(ct.beta),
        proof01: proveZeroOne(ctx, bind, ct, m, r, rng),
      });
      secretSelections.push({ optionId, m, r: encodeScalar(r) });
      cts.push(ct);
      rSum = scalarAdd(rSum, r);
    }
    const sumProof = proveContestSum(
      ctx,
      { countyId: style.countyId, alias, contestId: contest.contestId, limit: contest.selections },
      cts,
      rSum,
      rng,
    );
    contests.push({ contestId: contest.contestId, selections, sumProof });
    secretContests.push({ contestId: contest.contestId, selections: secretSelections });
  }
  const ballot: EncryptedBallotJson = {
    electionId,
    countyId: style.countyId,
    styleId: style.styleId,
    contests,
  };
  const secrets: BallotSecretsJson = {
    electionId,
    countyId: style.countyId,
    styleId: style.styleId,
    contests: secretContests,
  };
  return { ballot, secrets, trackingCode: computeTrackingCode(ballot) };
}

// ---- Verification (intake, DESIGN 10.3) -----------------------------------------------------

export type BallotRejectReason =
  | 'election_mismatch'
  | 'county_mismatch'
  | 'style_mismatch'
  | 'encoding'
  | 'identity_alpha'
  | 'proof01_invalid'
  | 'sum_proof_invalid';

export type BallotVerification =
  | { ok: true }
  | { ok: false; reason: BallotRejectReason; contestId: string | null; optionId: string | null };

function reject(
  reason: BallotRejectReason,
  contestId: string | null = null,
  optionId: string | null = null,
): BallotVerification {
  return { ok: false, reason, contestId, optionId };
}

// Shape check shared by verify and audit: same contest ids/order and option ids/order as the style.
function matchesStyleShape(
  contests: unknown,
  style: BallotStyleSpec,
): { ok: true } | { ok: false; contestId: string | null } {
  if (!Array.isArray(contests) || contests.length !== style.contests.length) {
    return { ok: false, contestId: null };
  }
  for (let i = 0; i < style.contests.length; i++) {
    const spec = style.contests[i]!;
    const contest: unknown = contests[i];
    if (typeof contest !== 'object' || contest === null) return { ok: false, contestId: null };
    const { contestId, selections } = contest as { contestId?: unknown; selections?: unknown };
    if (contestId !== spec.contestId) return { ok: false, contestId: null };
    if (!Array.isArray(selections) || selections.length !== spec.options.length) {
      return { ok: false, contestId: spec.contestId };
    }
    for (let j = 0; j < spec.options.length; j++) {
      const sel: unknown = selections[j];
      if (typeof sel !== 'object' || sel === null) return { ok: false, contestId: spec.contestId };
      if ((sel as { optionId?: unknown }).optionId !== spec.options[j]) {
        return { ok: false, contestId: spec.contestId };
      }
    }
  }
  return { ok: true };
}

interface DecodedSelection {
  optionId: string;
  ct: Ciphertext;
  json: EncryptedSelectionJson;
}

// Never throws. First failure wins, in this order: ids, style shape, decoding (identity alpha is
// reported separately), every 0-or-1 proof, every contest sum proof.
export function verifyEncryptedBallot(
  ballot: EncryptedBallotJson,
  params: { electionId: string; jointKey: RistrettoPoint; alias: string; style: BallotStyleSpec },
): BallotVerification {
  try {
    const { electionId, jointKey, alias, style } = params;
    if (typeof ballot !== 'object' || ballot === null) return reject('encoding');
    if (ballot.electionId !== electionId) return reject('election_mismatch');
    if (ballot.countyId !== style.countyId) return reject('county_mismatch');
    if (ballot.styleId !== style.styleId) return reject('style_mismatch');
    const shape = matchesStyleShape(ballot.contests, style);
    if (!shape.ok) return reject('style_mismatch', shape.contestId);

    const decoded: DecodedSelection[][] = [];
    for (const contest of ballot.contests) {
      const row: DecodedSelection[] = [];
      for (const sel of contest.selections) {
        let alpha: RistrettoPoint;
        try {
          alpha = decodePoint(sel.alpha);
        } catch {
          return reject('encoding', contest.contestId, sel.optionId);
        }
        // Identity alpha means r = 0, which publishes the vote in β.
        if (alpha.is0()) return reject('identity_alpha', contest.contestId, sel.optionId);
        try {
          const beta = decodePoint(sel.beta);
          const p = sel.proof01;
          for (const pt of [p.a0, p.b0, p.a1, p.b1]) decodePoint(pt);
          for (const sc of [p.c0, p.c1, p.z0, p.z1]) decodeScalar(sc);
          row.push({ optionId: sel.optionId, ct: { alpha, beta }, json: sel });
        } catch {
          return reject('encoding', contest.contestId, sel.optionId);
        }
      }
      try {
        decodePoint(contest.sumProof.a);
        decodePoint(contest.sumProof.b);
        decodeScalar(contest.sumProof.z);
      } catch {
        return reject('encoding', contest.contestId);
      }
      decoded.push(row);
    }

    const ctx: ProofContext = { electionId, jointKey };
    for (let i = 0; i < ballot.contests.length; i++) {
      const contestId = ballot.contests[i]!.contestId;
      for (const sel of decoded[i]!) {
        const bind = { countyId: ballot.countyId, alias, contestId, optionId: sel.optionId };
        if (!verifyZeroOne(ctx, bind, sel.ct, sel.json.proof01)) {
          return reject('proof01_invalid', contestId, sel.optionId);
        }
      }
    }
    for (let i = 0; i < ballot.contests.length; i++) {
      const contest = ballot.contests[i]!;
      const bind = {
        countyId: ballot.countyId,
        alias,
        contestId: contest.contestId,
        limit: style.contests[i]!.selections,
      };
      const cts = decoded[i]!.map((s) => s.ct);
      if (!verifyContestSum(ctx, bind, cts, contest.sumProof)) {
        return reject('sum_proof_invalid', contest.contestId);
      }
    }
    return { ok: true };
  } catch {
    return reject('encoding');
  }
}

// ---- Benaloh audit (DESIGN 8.5) -------------------------------------------------------------

export type AuditFailure =
  'style_mismatch' | 'encoding' | 'invalid_plaintext' | 'ciphertext_mismatch' | 'selection_count';

export type AuditResult =
  | { ok: true; trackingCode: Uint8Array; choices: Record<string, string[]> }
  | { ok: false; reason: AuditFailure; contestId: string | null; optionId: string | null };

function auditFail(
  reason: AuditFailure,
  contestId: string | null = null,
  optionId: string | null = null,
): AuditResult {
  return { ok: false, reason, contestId, optionId };
}

// Recomputes every ciphertext from the revealed (m, r) and compares encodings. Proof validity is the
// intake's job, so the alias is not needed. Never throws.
export function auditBallot(
  ballot: EncryptedBallotJson,
  secrets: BallotSecretsJson,
  params: { electionId: string; jointKey: RistrettoPoint; style: BallotStyleSpec },
): AuditResult {
  try {
    const { electionId, jointKey, style } = params;
    if (typeof ballot !== 'object' || ballot === null) return auditFail('style_mismatch');
    if (typeof secrets !== 'object' || secrets === null) return auditFail('style_mismatch');
    for (const doc of [ballot, secrets]) {
      if (
        doc.electionId !== electionId ||
        doc.countyId !== style.countyId ||
        doc.styleId !== style.styleId
      ) {
        return auditFail('style_mismatch');
      }
      const shape = matchesStyleShape(doc.contests, style);
      if (!shape.ok) return auditFail('style_mismatch', shape.contestId);
    }

    const choices: Record<string, string[]> = {};
    for (let i = 0; i < style.contests.length; i++) {
      const spec = style.contests[i]!;
      const contest = ballot.contests[i]!;
      const secretContest = secrets.contests[i]!;
      const chosen: string[] = [];
      for (let j = 0; j < spec.options.length; j++) {
        const optionId = spec.options[j]!;
        const sel = contest.selections[j]!;
        const secret = secretContest.selections[j]!;
        const m: unknown = secret.m;
        if (m !== 0 && m !== 1) return auditFail('invalid_plaintext', spec.contestId, optionId);
        let r: Scalar;
        try {
          r = decodeScalar(secret.r);
        } catch {
          return auditFail('encoding', spec.contestId, optionId);
        }
        const alpha = mulBase(r);
        const beta = (m === 1 ? BASE_POINT : IDENTITY_POINT).add(mul(jointKey, r));
        if (encodePoint(alpha) !== sel.alpha || encodePoint(beta) !== sel.beta) {
          return auditFail('ciphertext_mismatch', spec.contestId, optionId);
        }
        if (m === 1) chosen.push(optionId);
      }
      if (chosen.length !== spec.selections) return auditFail('selection_count', spec.contestId);
      choices[spec.contestId] = chosen;
    }
    return { ok: true, trackingCode: computeTrackingCode(ballot), choices };
  } catch {
    return auditFail('encoding');
  }
}
