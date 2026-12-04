// The ballot page as a pure reducer (DESIGN 8.4, 8.5, 10.4-10.6, 15; Phase 4b spec 5.3): load and
// verify the ballot, create the voting passkey on first use, pick the choice, encrypt in the page,
// show the tracking code BEFORE Cast or Audit, audit (reveal, verify, spoil, encrypt again) or cast
// to the county, state and federal at once, then the three confirmation lines. The choice and the
// ballot randomness live only in this state (page memory): once a ballot is cast only its
// CastSummary stays, and nothing here is ever written anywhere. Pure: no DOM, no Vite, no clock
// unless passed in, so web/test covers every transition under plain Node.
import type { MyBallotResponse } from '@vs/shared';
import {
  ballotSync,
  ManifestRefusedError,
  TierCallError,
  type AuditOutcome,
  type BallotContext,
  type CheckLine,
  type Choices,
  type CountyTiers,
  type MismatchReport,
  type PreparedBallot,
  type SpoilLine,
  type TierLine,
  type TierRole,
} from '@vs/voting-client';
import type { Receipt } from '@vs/shared';
import { TierNotDeployedError } from './tiers.js';
import { votingErrorText } from './voting.js';

export const ROLES: readonly TierRole[] = ['county', 'state', 'federal'];

export type BlockedReason =
  | 'signed_out'
  | 'not_registered'
  | 'not_open_yet'
  | 'closed'
  | 'outside_window'
  | 'manifest_refused'
  | 'unsupported_server'
  | 'ballot_conflict'
  | 'load_failed';

/** What stays of a ballot once it is cast: no choices map, no randomness. */
export interface CastSummary {
  electionId: string;
  countyId: string;
  alias: string;
  seq: number;
  tc: string;
  trackingCode: string;
  choiceLabel: string;
}

export interface Resume {
  seq: number;
  choices: Choices;
}

export type BallotFlowState =
  | { step: 'loading' }
  | { step: 'blocked'; reason: BlockedReason; detail: string | null; retryable: boolean }
  | {
      step: 'key';
      ctx: BallotContext;
      mode: 'create' | 'replace';
      busy: boolean;
      error: string | null;
      resume: Resume | null;
    }
  | { step: 'key_wait'; ctx: BallotContext; credentialId: string; resume: Resume | null }
  | {
      /** A ballot some tier holds and another lacks: re-sent word for word before anything else. */
      step: 'sync';
      ctx: BallotContext;
      seq: number; // the newest ballot number any tier holds
      lagging: TierRole[];
      resending: { seq: number; lines: Record<TierRole, TierLine> } | null;
      error: string | null;
    }
  | {
      step: 'previous';
      ctx: BallotContext;
      last: { seq: number; tc: string };
      check: Record<TierRole, CheckLine> | null;
      checking: boolean;
    }
  | {
      step: 'choose';
      ctx: BallotContext;
      seq: number;
      choices: Readonly<Record<string, string>>;
      error: string | null;
    }
  | {
      step: 'review';
      ctx: BallotContext;
      seq: number;
      choices: Choices;
      prepared: PreparedBallot;
      signing: boolean;
      error: string | null;
      keyMissing: boolean;
    }
  | {
      step: 'audited';
      ctx: BallotContext;
      seq: number;
      choices: Choices;
      audit: AuditOutcome;
      spoil: Record<TierRole, SpoilLine>;
    }
  | { step: 'casting'; ctx: BallotContext; cast: CastSummary; lines: Record<TierRole, TierLine> }
  | {
      step: 'finished';
      ctx: BallotContext;
      cast: CastSummary;
      lines: Record<TierRole, TierLine>;
      reports: MismatchReport[];
      receipt: Receipt | null;
    };

export type BallotStep = BallotFlowState['step'];

export type BallotFlowAction =
  | { type: 'loaded'; ctx: BallotContext }
  | { type: 'load_failed'; reason: BlockedReason; detail: string | null; retryable: boolean }
  | { type: 'retry_load' }
  | { type: 'sync_progress'; seq: number; lines: Record<TierRole, TierLine> }
  | { type: 'sync_failed'; message: string }
  | { type: 'sync_retry' }
  | { type: 'synced' }
  | { type: 'key_started' }
  | { type: 'key_created'; credentialId: string; ready: boolean; ctx: BallotContext }
  | { type: 'key_failed'; message: string }
  | { type: 'key_ready'; ctx: BallotContext }
  | { type: 'replace_key' }
  | { type: 'previous_checking' }
  | { type: 'previous_checked'; check: Record<TierRole, CheckLine> }
  | { type: 'start_revote'; ctx: BallotContext }
  | { type: 'choose'; contestId: string; optionId: string }
  | { type: 'encrypted'; prepared: PreparedBallot }
  | { type: 'encrypt_failed'; message: string }
  | { type: 'sign_started' }
  | { type: 'sign_failed'; message: string; keyMissing: boolean }
  | { type: 'cast_started'; lines: Record<TierRole, TierLine> }
  | { type: 'cast_progress'; lines: Record<TierRole, TierLine> }
  | {
      type: 'cast_finished';
      lines: Record<TierRole, TierLine>;
      reports: MismatchReport[];
      receipt: Receipt | null;
    }
  | { type: 'audit_done'; audit: AuditOutcome; spoil: Record<TierRole, SpoilLine> }
  | { type: 'spoil_progress'; spoil: Record<TierRole, SpoilLine> }
  | { type: 'reencrypted'; prepared: PreparedBallot }
  | { type: 'change_choice' };

export function initialBallotFlow(): BallotFlowState {
  return { step: 'loading' };
}

// ---- helpers on the ballot context ----

/** The alias's active voting key (0 or 1 of them), or null. */
export function activeKey(
  ctx: BallotContext,
): { credentialId: string; boardSeq: number; ready: boolean } | null {
  return ctx.votingKeys[0] ?? null;
}

/** The credential id to sign with: the active key once its state and federal stored it. */
export function readyKeyId(ctx: BallotContext): string | null {
  const key = activeKey(ctx);
  return key !== null && key.ready ? key.credentialId : null;
}

/** True when ballot `seq` is allowed by the server's BALLOT_SEQ_LIMIT (null = no limit). */
export function withinSeqLimit(ctx: BallotContext, seq: number): boolean {
  return ctx.seqLimit === null || seq <= ctx.seqLimit;
}

/**
 * The context updated with a fresh GET /me/ballot answer (key changes, the next ballot number).
 * The verified manifest stays; an answer for another election, county or alias is ignored.
 */
export function withMyBallot(ctx: BallotContext, my: MyBallotResponse): BallotContext {
  if (my.electionId !== ctx.electionId || my.countyId !== ctx.countyId || my.alias !== ctx.alias) {
    return ctx;
  }
  return {
    ...ctx,
    nextSeq: my.nextSeq,
    lastBallot: my.lastBallot === null ? null : { seq: my.lastBallot.seq, tc: my.lastBallot.tc },
    votingKeys: my.votingKeys.map((k) => ({
      credentialId: k.credentialId,
      boardSeq: k.boardSeq,
      ready: k.ready,
    })),
    votingKeysLeft: my.votingKeysLeft,
    seqLimit: my.seqLimit,
  };
}

/**
 * The context with a voting key the county just accepted (createVotingKey's answer) as the active
 * one, whatever a GET /me/ballot read a moment later said.
 */
export function withCreatedKey(
  ctx: BallotContext,
  created: { credentialId: string; boardSeq: number | null; ready: boolean },
): BallotContext {
  const listed = ctx.votingKeys.find((k) => k.credentialId === created.credentialId);
  return {
    ...ctx,
    votingKeys: [
      {
        credentialId: created.credentialId,
        boardSeq: listed?.boardSeq ?? created.boardSeq ?? 0,
        ready: created.ready || listed?.ready === true,
      },
    ],
  };
}

/** Why loading the ballot failed, for the 'load_failed' action. */
export function loadFailure(err: unknown): {
  reason: BlockedReason;
  detail: string | null;
  retryable: boolean;
} {
  if (err instanceof ManifestRefusedError) {
    if (err.reason === 'not_open') {
      const closed = /CLOSED|TALLYING|CERTIFIED/.test(err.detail);
      return { reason: closed ? 'closed' : 'not_open_yet', detail: null, retryable: !closed };
    }
    return { reason: 'manifest_refused', detail: votingErrorText(err), retryable: false };
  }
  if (err instanceof TierNotDeployedError) {
    return { reason: 'load_failed', detail: err.message, retryable: false };
  }
  if (err instanceof TierCallError) {
    if (err.status === 401) return { reason: 'signed_out', detail: null, retryable: false };
    if (err.status === 404) return { reason: 'unsupported_server', detail: null, retryable: true };
    switch (err.code) {
      case 'not_registered':
        return { reason: 'not_registered', detail: null, retryable: false };
      case 'election_not_open_yet':
        return { reason: 'not_open_yet', detail: null, retryable: true };
      case 'election_closed':
        return { reason: 'closed', detail: null, retryable: false };
      case 'outside_window':
        return { reason: 'outside_window', detail: null, retryable: true };
    }
    return { reason: 'load_failed', detail: votingErrorText(err), retryable: err.retryable };
  }
  return {
    reason: 'load_failed',
    detail: err instanceof Error && err.message.length > 0 ? err.message : null,
    retryable: true,
  };
}

/** Every line 'waiting' (the moment the cast starts). */
export function waitingLines(tiers: CountyTiers): Record<TierRole, TierLine> {
  const line = (role: TierRole): TierLine => ({
    role,
    tierId: tiers[role],
    state: 'waiting',
    attempt: 0,
    nextRetryAt: null,
    boardSeq: null,
    signed: null,
    problem: null,
  });
  return { county: line('county'), state: line('state'), federal: line('federal') };
}

/** Every spoil line 'sending' (the moment the audit's spoil posts start). */
export function sendingSpoilLines(tiers: CountyTiers): Record<TierRole, SpoilLine> {
  const line = (role: TierRole): SpoilLine => ({
    role,
    tierId: tiers[role],
    state: 'sending',
    attempt: 0,
    nextRetryAt: null,
    boardSeq: null,
    problem: null,
  });
  return { county: line('county'), state: line('state'), federal: line('federal') };
}

function everyContestChosen(
  ctx: BallotContext,
  choices: Readonly<Record<string, string>>,
): boolean {
  return ctx.contests.every((c) => {
    const optionId = choices[c.contestId];
    return optionId !== undefined && c.options.some((o) => o.optionId === optionId);
  });
}

function chooseStep(ctx: BallotContext, resume: Resume | null): BallotFlowState {
  return {
    step: 'choose',
    ctx,
    seq: resume?.seq ?? ctx.nextSeq,
    choices: resume === null ? {} : { ...resume.choices },
    error: null,
  };
}

function afterLoad(ctx: BallotContext): BallotFlowState {
  // Never offer a new ballot while the three tiers disagree about the newest one (DESIGN 10.3
  // step 6): a ballot one tier missed is re-sent first; two different ballots under one number
  // cannot be repaired here.
  const sync = ballotSync(ctx.tierNewest);
  if (sync.kind === 'conflict') {
    return { step: 'blocked', reason: 'ballot_conflict', detail: null, retryable: false };
  }
  if (sync.kind === 'behind') {
    return {
      step: 'sync',
      ctx,
      seq: sync.seq,
      lagging: sync.lagging,
      resending: null,
      error: null,
    };
  }
  if (ctx.lastBallot !== null) {
    return { step: 'previous', ctx, last: { ...ctx.lastBallot }, check: null, checking: false };
  }
  const key = activeKey(ctx);
  if (key !== null && key.ready) return chooseStep(ctx, null);
  if (key !== null) return { step: 'key_wait', ctx, credentialId: key.credentialId, resume: null };
  return { step: 'key', ctx, mode: 'create', busy: false, error: null, resume: null };
}

// ---- selectors ----

/** All three tiers answered with a confirmation that verified. */
export function allConfirmed(lines: Readonly<Record<TierRole, TierLine>>): boolean {
  return ROLES.every((r) => lines[r].state === 'confirmed');
}

/** All three tiers list the ballot as the voter's current one (Check my vote). */
export function allActive(check: Readonly<Record<TierRole, CheckLine>> | null): boolean {
  return check !== null && ROLES.every((r) => check[r].state === 'active');
}

/**
 * Re-voting (seq + 1) is offered only after the previous ballot is confirmed at all three tiers
 * (this tab), or, from a fresh tab, after Check my vote found it active at all three: without the
 * catch-up forwarder a tier that missed ballot n would refuse ballot n + 1 as out of order.
 */
export function canRevote(state: BallotFlowState): boolean {
  if (state.step === 'finished') {
    return allConfirmed(state.lines) && withinSeqLimit(state.ctx, state.cast.seq + 1);
  }
  if (state.step === 'previous') {
    return allActive(state.check) && withinSeqLimit(state.ctx, state.ctx.nextSeq);
  }
  return false;
}

export const ALL_CONFIRMED_TEXT = 'Your vote has been confirmed across all 3 databases.';

/** The all-three sentence, only once the cast finished and every tier confirmed; else null. */
export function allConfirmedText(state: BallotFlowState): string | null {
  return state.step === 'finished' && allConfirmed(state.lines) ? ALL_CONFIRMED_TEXT : null;
}

function seconds(ms: number): number {
  return Math.max(0, Math.ceil(ms / 1000));
}

/** One line's status in words (the part after the choice). */
export function lineStatusText(line: TierLine, nowMs: number = Date.now()): string {
  switch (line.state) {
    case 'waiting':
      return 'Waiting…';
    case 'sending':
      return line.attempt > 1 ? `Sending… (attempt ${line.attempt})` : 'Sending…';
    case 'retrying': {
      const next =
        line.nextRetryAt === null ? '' : `, next try in ${seconds(line.nextRetryAt - nowMs)} s`;
      return `Retrying… ⟳ (attempt ${line.attempt}${next})`;
    }
    case 'confirmed':
      return `Confirmed ✓ board #${String(line.boardSeq)}`;
    case 'mismatch':
      return 'Mismatch ✗';
    case 'refused':
      return `Refused (${line.problem?.code ?? 'unknown'})`;
    case 'gave_up':
      return `No answer ✗ (gave up after ${line.attempt} tries)`;
  }
}

/** "County Vote (Dallas County) - Team A - Confirmed ✓ board #1042". */
export function confirmationLineText(
  line: TierLine,
  label: string,
  choiceLabel: string,
  nowMs: number = Date.now(),
): string {
  return `${label} - ${choiceLabel} - ${lineStatusText(line, nowMs)}`;
}

/** The heading the page shows (and focuses) for each step. */
export function stepHeading(state: BallotFlowState): string {
  switch (state.step) {
    case 'loading':
      return 'Checking your ballot';
    case 'blocked':
      return state.reason === 'signed_out' ? 'Sign in to vote' : 'You cannot vote here right now';
    case 'key':
      return state.mode === 'create' ? 'Create your voting passkey' : 'Create a new voting passkey';
    case 'key_wait':
      return 'Storing your voting passkey';
    case 'sync':
      return 'Finishing your earlier ballot';
    case 'previous':
      return 'You have already voted';
    case 'choose':
      return state.seq > 1 ? 'Change your vote' : 'Make your choice';
    case 'review':
      return 'Your tracking code';
    case 'audited':
      return 'Audit result';
    case 'casting':
      return 'Casting your ballot';
    case 'finished':
      return allConfirmed(state.lines) ? 'Your vote is confirmed' : 'Your ballot was sent';
  }
}

// ---- the security checklist (the visible "security theatre" of a privacy class) ----

export type SecurityCheckId =
  | 'session'
  | 'manifest'
  | 'joint_key'
  | 'same_manifest'
  | 'alias'
  | 'ballot_numbers'
  | 'voting_key'
  | 'roster'
  | 'encrypt'
  | 'proofs'
  | 'tracking_code'
  | 'signature'
  | 'county'
  | 'state'
  | 'federal';

export type SecurityCheckStatus = 'todo' | 'running' | 'done' | 'failed';

export interface SecurityCheck {
  id: SecurityCheckId;
  label: string;
  status: SecurityCheckStatus;
}

export const SECURITY_CHECK_IDS: readonly SecurityCheckId[] = [
  'session',
  'manifest',
  'joint_key',
  'same_manifest',
  'alias',
  'ballot_numbers',
  'voting_key',
  'roster',
  'encrypt',
  'proofs',
  'tracking_code',
  'signature',
  'county',
  'state',
  'federal',
];

export const SECURITY_STATUS_TEXT: Readonly<Record<SecurityCheckStatus, string>> = {
  todo: 'Not yet',
  running: 'In progress',
  done: 'Done',
  failed: 'Failed',
};

/** The county's and its state's names, e.g. { county: 'Dallas County', state: 'State of Texas' }. */
export interface ChecklistNames {
  county: string;
  state: string;
}

export function securityCheckLabels(names: ChecklistNames): Record<SecurityCheckId, string> {
  const tier = (name: string) =>
    `${name} signature checked against its pinned key; tracking code matches`;
  return {
    session: 'Signed in with your sign-in passkey',
    manifest: "Federal's signed manifest checked against the federal key built into this site",
    joint_key: "Election key is the sum of the four trustees' keys, each with a proof",
    same_manifest: 'Your county holds the same manifest as federal',
    alias: `Anonymous alias for this election from ${names.county}`,
    ballot_numbers: `Your ballots so far agree at ${names.county}, ${names.state} and Federal`,
    voting_key: 'Voting passkey for this election, separate from your sign-in passkey',
    roster: `Voting passkey stored at ${names.county}, ${names.state} and Federal`,
    encrypt: 'Choice encrypted in this browser: ElGamal on ristretto255',
    proofs: 'Proofs: each option is 0 or 1, exactly one choice per contest',
    tracking_code: 'Tracking code shown before you choose Cast or Audit',
    signature:
      'Ballot signed by your voting passkey: election, alias, ballot number and tracking code',
    county: tier(names.county),
    state: tier(names.state),
    federal: tier('Federal'),
  };
}

function lineCheck(line: TierLine): SecurityCheckStatus {
  switch (line.state) {
    case 'confirmed':
      return 'done';
    case 'mismatch':
    case 'refused':
    case 'gave_up':
      return 'failed';
    default:
      return 'running';
  }
}

function checkLineCheck(line: CheckLine): SecurityCheckStatus {
  switch (line.state) {
    case 'active':
    case 'superseded':
      return 'done';
    case 'invalid':
      return 'failed';
    default:
      return 'todo';
  }
}

/** The key checks from the context alone: done once a ready key exists. */
function keyChecks(
  ctx: BallotContext,
): Pick<Record<SecurityCheckId, SecurityCheckStatus>, 'voting_key' | 'roster'> {
  const key = activeKey(ctx);
  if (key === null) return { voting_key: 'todo', roster: 'todo' };
  return { voting_key: 'done', roster: key.ready ? 'done' : 'running' };
}

/** The checks in order, each with its status for this step. */
export function securityChecklist(state: BallotFlowState, names: ChecklistNames): SecurityCheck[] {
  const s: Record<SecurityCheckId, SecurityCheckStatus> = Object.fromEntries(
    SECURITY_CHECK_IDS.map((id) => [id, 'todo']),
  ) as Record<SecurityCheckId, SecurityCheckStatus>;
  const loaded = (): void => {
    s.session = 'done';
    s.manifest = 'done';
    s.joint_key = 'done';
    s.same_manifest = 'done';
    s.alias = 'done';
    s.ballot_numbers = 'done';
  };
  const encrypted = (): void => {
    s.encrypt = 'done';
    s.proofs = 'done';
    s.tracking_code = 'done';
  };

  switch (state.step) {
    case 'loading':
      s.session = 'done';
      s.manifest = 'running';
      s.joint_key = 'running';
      s.same_manifest = 'running';
      s.alias = 'running';
      break;
    case 'blocked':
      switch (state.reason) {
        case 'signed_out':
          s.session = 'failed';
          break;
        case 'manifest_refused':
          s.session = 'done';
          s.manifest = 'failed';
          break;
        case 'ballot_conflict':
          loaded();
          s.ballot_numbers = 'failed';
          break;
        default:
          s.session = 'done';
          s.alias = 'failed';
      }
      break;
    case 'key':
      loaded();
      s.voting_key = state.busy ? 'running' : state.error !== null ? 'failed' : 'todo';
      break;
    case 'key_wait':
      loaded();
      s.voting_key = 'done';
      s.roster = 'running';
      break;
    case 'sync':
      loaded();
      s.ballot_numbers = state.error !== null ? 'failed' : 'running';
      break;
    case 'previous':
      loaded();
      Object.assign(s, keyChecks(state.ctx));
      if (state.check !== null) {
        for (const r of ROLES) s[r] = checkLineCheck(state.check[r]);
      } else if (state.checking) {
        for (const r of ROLES) s[r] = 'running';
      }
      break;
    case 'choose':
      loaded();
      Object.assign(s, keyChecks(state.ctx));
      break;
    case 'review':
      loaded();
      Object.assign(s, keyChecks(state.ctx));
      encrypted();
      s.signature = state.signing ? 'running' : state.error !== null ? 'failed' : 'todo';
      break;
    case 'audited':
      loaded();
      Object.assign(s, keyChecks(state.ctx));
      encrypted();
      break;
    case 'casting':
    case 'finished':
      loaded();
      s.voting_key = 'done';
      s.roster = 'done';
      encrypted();
      s.signature = 'done';
      for (const r of ROLES) s[r] = lineCheck(state.lines[r]);
      break;
  }
  const labels = securityCheckLabels(names);
  return SECURITY_CHECK_IDS.map((id) => ({ id, label: labels[id], status: s[id] }));
}

// ---- the reducer ----

/** Any pair not handled returns `s` itself (the same object). */
export function ballotFlowReducer(s: BallotFlowState, a: BallotFlowAction): BallotFlowState {
  if (a.type === 'load_failed') {
    return { step: 'blocked', reason: a.reason, detail: a.detail, retryable: a.retryable };
  }
  switch (s.step) {
    case 'loading':
      if (a.type === 'loaded') return afterLoad(a.ctx);
      return s;

    case 'blocked':
      if (a.type === 'retry_load' && s.retryable) return { step: 'loading' };
      return s;

    case 'key':
      switch (a.type) {
        case 'key_started':
          return { ...s, busy: true, error: null };
        case 'key_failed':
          return { ...s, busy: false, error: a.message };
        case 'key_created':
          return a.ready
            ? chooseStep(a.ctx, s.resume)
            : { step: 'key_wait', ctx: a.ctx, credentialId: a.credentialId, resume: s.resume };
        default:
          return s;
      }

    case 'key_wait':
      if (a.type === 'key_ready') return chooseStep(a.ctx, s.resume);
      return s;

    case 'sync':
      switch (a.type) {
        case 'sync_progress':
          return { ...s, resending: { seq: a.seq, lines: a.lines }, error: null };
        case 'sync_failed':
          return { ...s, error: a.message };
        case 'sync_retry':
          return s.error === null ? s : { ...s, resending: null, error: null };
        case 'synced':
          return { step: 'loading' }; // load again: every tier now holds the same newest ballot
        default:
          return s;
      }

    case 'previous':
      switch (a.type) {
        case 'previous_checking':
          return { ...s, checking: true };
        case 'previous_checked':
          return { ...s, check: a.check, checking: false };
        case 'start_revote':
          if (allActive(s.check) && withinSeqLimit(a.ctx, a.ctx.nextSeq)) {
            return chooseStep(a.ctx, null);
          }
          return s;
        default:
          return s;
      }

    case 'choose':
      switch (a.type) {
        case 'choose': {
          const contest = s.ctx.contests.find((c) => c.contestId === a.contestId);
          if (contest === undefined || !contest.options.some((o) => o.optionId === a.optionId)) {
            return s;
          }
          return { ...s, choices: { ...s.choices, [a.contestId]: a.optionId }, error: null };
        }
        case 'encrypted':
          if (a.prepared.seq !== s.seq || !everyContestChosen(s.ctx, s.choices)) return s;
          return {
            step: 'review',
            ctx: s.ctx,
            seq: s.seq,
            choices: { ...s.choices },
            prepared: a.prepared,
            signing: false,
            error: null,
            keyMissing: false,
          };
        case 'encrypt_failed':
          return { ...s, error: a.message };
        default:
          return s;
      }

    case 'review':
      switch (a.type) {
        case 'sign_started':
          return { ...s, signing: true, error: null, keyMissing: false };
        case 'sign_failed':
          return { ...s, signing: false, error: a.message, keyMissing: a.keyMissing };
        case 'replace_key':
          return {
            step: 'key',
            ctx: s.ctx,
            mode: 'replace',
            busy: false,
            error: null,
            resume: { seq: s.seq, choices: s.choices },
          };
        case 'audit_done':
          // The audited ballot (its randomness revealed) is dropped here: it can never be cast.
          return {
            step: 'audited',
            ctx: s.ctx,
            seq: s.seq,
            choices: s.choices,
            audit: a.audit,
            spoil: a.spoil,
          };
        case 'cast_started': {
          const p = s.prepared;
          // Only the summary stays: the choices map and the ballot randomness are dropped.
          return {
            step: 'casting',
            ctx: s.ctx,
            cast: {
              electionId: p.electionId,
              countyId: p.countyId,
              alias: p.alias,
              seq: p.seq,
              tc: p.tc,
              trackingCode: p.trackingCode,
              choiceLabel: p.choiceLabel,
            },
            lines: a.lines,
          };
        }
        default:
          return s;
      }

    case 'audited':
      switch (a.type) {
        case 'spoil_progress':
          return { ...s, spoil: a.spoil };
        case 'reencrypted':
          if (a.prepared.seq !== s.seq) return s;
          return {
            step: 'review',
            ctx: s.ctx,
            seq: s.seq,
            choices: s.choices,
            prepared: a.prepared,
            signing: false,
            error: null,
            keyMissing: false,
          };
        case 'change_choice':
          return { step: 'choose', ctx: s.ctx, seq: s.seq, choices: { ...s.choices }, error: null };
        default:
          return s;
      }

    case 'casting':
      switch (a.type) {
        case 'cast_progress':
          return { ...s, lines: a.lines };
        case 'cast_finished':
          return {
            step: 'finished',
            ctx: s.ctx,
            cast: s.cast,
            lines: a.lines,
            reports: a.reports,
            receipt: a.receipt,
          };
        default:
          return s;
      }

    case 'finished':
      if (
        a.type === 'start_revote' &&
        allConfirmed(s.lines) &&
        a.ctx.nextSeq === s.cast.seq + 1 &&
        withinSeqLimit(a.ctx, a.ctx.nextSeq)
      ) {
        return chooseStep(a.ctx, null);
      }
      return s;
  }
}

// ---- text for the other parts of the page ----

/** What a blocked ballot page says (detail, escaped, is shown under it when present). */
export const BLOCKED_TEXT: Readonly<Record<BlockedReason, string>> = {
  signed_out: 'Sign in with your passkey first, then open the ballot again.',
  not_registered:
    "You are not registered for this election's year (yet), so you have no ballot in it. " +
    'Registration is per year: register for its year, then come back.',
  not_open_yet:
    'Your county has not opened this election yet (it may still be catching up with federal). ' +
    'Try again in a moment.',
  closed: 'Voting in this election has closed.',
  outside_window: 'The voting window of this election is not open right now.',
  manifest_refused:
    'The election could not be verified in your browser, so this page will not encrypt a ballot.',
  unsupported_server:
    'The demo server does not offer voting yet (it runs an older version than this website).',
  ballot_conflict:
    'Two databases hold different ballots under the same ballot number for you, so this page will ' +
    'not encrypt a new one. This needs an election official.',
  load_failed: 'Your ballot could not be loaded.',
};

/** A spoil line in words: "Spoiled ✓ board #12", "Retrying… ⟳ (attempt 2)". */
export function spoilLineText(line: SpoilLine): string {
  switch (line.state) {
    case 'sending':
      return 'Sending…';
    case 'retrying':
      return `Retrying… ⟳ (attempt ${line.attempt})`;
    case 'spoiled':
      return `Spoiled ✓ board #${String(line.boardSeq)}`;
    case 'refused':
      return `Refused (${line.problem?.code ?? 'unknown'})`;
    case 'gave_up':
      return `No answer ✗ (gave up after ${line.attempt} tries)`;
  }
}

export const REPORT_OUTCOME_TEXT: Readonly<Record<MismatchReport['outcome'], string>> = {
  recorded: 'recorded as an alert on its public board',
  duplicate: 'already recorded',
  refused: 'refused',
  unreachable: 'did not answer',
  no_evidence: 'the answer was not a signed confirmation, so there is nothing to prove',
};

/** "Reported to State Vote (State of Texas): recorded as an alert on its public board". */
export function reportText(r: MismatchReport, labels: Readonly<Record<TierRole, string>>): string {
  if (r.outcome === 'no_evidence') {
    return `Not reported to ${labels[r.to]}: ${REPORT_OUTCOME_TEXT.no_evidence}`;
  }
  const code = r.outcome === 'refused' && r.code !== null ? ` (${r.code})` : '';
  return `Reported to ${labels[r.to]}: ${REPORT_OUTCOME_TEXT[r.outcome]}${code}`;
}
