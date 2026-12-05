// Voter registration wire shapes (DESIGN 5): the public county API, the registrar API, and the
// tier-signed county -> state and state -> federal calls. Browser-safe (zod only).
import { z } from 'zod';
import { EnrollmentPurposeSchema } from './auth.js';
import { EnrollmentCodeSchema, StatewideIdSchema } from './codes.js';
import { IdentityInputSchema } from './identity.js';
import { PassphraseKeySchema } from './passphrase.js';
import {
  B64u32Schema,
  CountSchema,
  IsoTimestampSchema,
  TierIdSchema,
  UuidSchema,
} from './primitives.js';
import { YearSchema } from './year.js';

export const StatusTokenSchema = B64u32Schema;
export const ApplicationStatusSchema = z.enum([
  'submitted',
  'rejected',
  'approved',
  'pending_federal',
  'registered',
  'pending_review',
]);
export const RegistrarRejectReasonSchema = z.enum([
  'identity_not_verified',
  'not_eligible',
  'duplicate_application',
  'other',
]);
// 'registration_year_passed' (Phase 5a): the application's registration year ended before it was
// decided (a county approve, or the state's registry answer, after January 1st or Start next year).
export const StateRejectReasonSchema = z.enum([
  'dmv_no_match',
  'already_registered',
  'registration_year_passed',
]);
export const ReviewReasonSchema = z.enum(['same_name_and_dob', 'cross_state_match']);
export const ApplicationReasonSchema = z.enum([
  'identity_not_verified',
  'not_eligible',
  'duplicate_application',
  'other',
  'dmv_no_match',
  'already_registered',
  'same_name_and_dob',
  'cross_state_match',
  'registration_year_passed',
]);

// ---- county, public ----
export const ApplicationRequestSchema = z.strictObject({
  countyId: TierIdSchema,
  identity: IdentityInputSchema,
  // Phase 5a: the year the page registers for; absent: the county's current year (the old site).
  registrationYear: YearSchema.optional(),
  // The enrollment passphrase: the public half of the key the browser derived from the voter's
  // passphrase, with its salt and Argon2id parameters. Absent (the old site): a legacy registration
  // whose codes enroll alone (12 characters, 15 minutes).
  passphraseKey: PassphraseKeySchema.optional(),
});
export const ApplicationCreatedSchema = z.strictObject({
  applicationId: UuidSchema,
  countyId: TierIdSchema,
  status: z.literal('submitted'),
  statusToken: StatusTokenSchema, // shown once; the applicant keeps it
  submittedAt: IsoTimestampSchema,
});
// No PII.
export const ApplicationStatusViewSchema = z.strictObject({
  applicationId: UuidSchema,
  countyId: TierIdSchema,
  status: ApplicationStatusSchema,
  reason: ApplicationReasonSchema.nullable(),
  submittedAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

// ---- county, registrar ----
export const EnrollmentSummarySchema = z.strictObject({
  principalCreated: z.boolean(),
  activePasskeys: CountSchema,
  activeCodeExpiresAt: IsoTimestampSchema.nullable(),
});
export const RegistrarApplicationSchema = z.strictObject({
  applicationId: UuidSchema,
  countyId: TierIdSchema,
  status: ApplicationStatusSchema,
  reason: ApplicationReasonSchema.nullable(),
  identity: IdentityInputSchema, // PII: registrar screen only
  statewideId: StatewideIdSchema.nullable(),
  submittedAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  decidedAt: IsoTimestampSchema.nullable(),
  enrollment: EnrollmentSummarySchema,
});
export const RegistrarQueueSchema = z.strictObject({
  countyId: TierIdSchema,
  submitted: z.array(RegistrarApplicationSchema).max(100), // oldest first
  recent: z.array(RegistrarApplicationSchema).max(50), // everything else, newest updatedAt first
});
export const RejectRequestSchema = z.strictObject({ reason: RegistrarRejectReasonSchema });
// Approve and enrollment-code bodies (was EmptyRequestSchema; {} stays valid). acceptLongCodes: the
// page can show a 16-character code; without it the county never answers with one (the old site).
export const RegistrarCodeRequestSchema = z.strictObject({
  acceptLongCodes: z.literal(true).optional(),
});
export const RecoveryRequestSchema = z.strictObject({
  identityReverified: z.literal(true),
  acceptLongCodes: z.literal(true).optional(), // new, optional (see RegistrarCodeRequestSchema)
});
export const EnrollmentCodeIssueSchema = z.strictObject({
  code: EnrollmentCodeSchema,
  expiresAt: IsoTimestampSchema,
  purpose: EnrollmentPurposeSchema,
});
export const RegistrarActionResponseSchema = z.strictObject({
  application: RegistrarApplicationSchema,
  enrollmentCode: EnrollmentCodeIssueSchema.nullable(), // shown once
  stateContacted: z.boolean(),
});

// ---- county, voter ----
export const VoterRegistrationViewSchema = z.strictObject({
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  status: ApplicationStatusSchema,
  reason: ApplicationReasonSchema.nullable(),
  statewideId: StatewideIdSchema.nullable(),
});

// ---- county, Phase 5a: registration per year ----
export const APPLICATION_REGISTRATION_FORMAT = 'vs-application-registration/v1';
/** 'renewal': the registration renewed an account of an earlier year (same principal, passkeys). */
export const AccountKindSchema = z.enum(['new', 'renewal']);
// GET /applications/:id/registration (status token as Bearer). No PII.
export const ApplicationRegistrationViewSchema = z
  .strictObject({
    format: z.literal(APPLICATION_REGISTRATION_FORMAT),
    applicationId: UuidSchema,
    countyId: TierIdSchema,
    registrationYear: YearSchema,
    status: ApplicationStatusSchema,
    reason: ApplicationReasonSchema.nullable(),
    account: AccountKindSchema.nullable(), // null unless status is registered or pending_review
    passkeyEnrolled: z.boolean().nullable(), // null exactly when account is null
    submittedAt: IsoTimestampSchema,
    updatedAt: IsoTimestampSchema,
  })
  .superRefine((v, ctx) => {
    if ((v.account === null) !== (v.passkeyEnrolled === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['passkeyEnrolled'],
        message: 'passkeyEnrolled is null exactly when account is null',
      });
    }
    if (v.account !== null && v.status !== 'registered' && v.status !== 'pending_review') {
      ctx.addIssue({
        code: 'custom',
        path: ['account'],
        message: 'account is shown only for a registered or pending_review application',
      });
    }
  });

export const VOTER_REGISTRATIONS_FORMAT = 'vs-voter-registrations/v1';
export const MAX_VOTER_REGISTRATIONS = 20;
// GET /voter/registrations (voter session): every application of this voter account, newest year
// first.
export const VoterRegistrationsViewSchema = z.strictObject({
  format: z.literal(VOTER_REGISTRATIONS_FORMAT),
  countyId: TierIdSchema,
  currentYear: YearSchema, // the county's current year
  registrations: z
    .array(
      z.strictObject({
        applicationId: UuidSchema,
        registrationYear: YearSchema,
        status: ApplicationStatusSchema,
        reason: ApplicationReasonSchema.nullable(),
        statewideId: StatewideIdSchema.nullable(),
      }),
    )
    .max(MAX_VOTER_REGISTRATIONS),
});

export const RECOVER_ACCOUNT_FORMAT = 'vs-recover-account/v1';
export const RecoverAccountOutcomeSchema = z.enum(['recovered', 'code_issued', 'revoked_held']);
// POST /registrar/applications/:id/recover-account (registrar). Body: RecoveryRequestSchema. No PII,
// no id of the recovered application.
export const RecoverAccountResponseSchema = z
  .strictObject({
    format: z.literal(RECOVER_ACCOUNT_FORMAT),
    applicationId: UuidSchema, // the submitted application that proved the details (now rejected)
    countyId: TierIdSchema,
    registrationYear: YearSchema,
    outcome: RecoverAccountOutcomeSchema,
    enrollmentCode: EnrollmentCodeIssueSchema.nullable(), // shown once
  })
  .refine((r) => (r.enrollmentCode === null) === (r.outcome === 'revoked_held'), {
    path: ['enrollmentCode'],
    message: "a code is issued exactly when the outcome is not 'revoked_held'",
  });

// ---- county -> state (tier-signed) ----
export const DmvVerifyRequestSchema = z.strictObject({
  countyId: TierIdSchema,
  identity: IdentityInputSchema,
});
export const DmvVerifyResponseSchema = z.strictObject({ result: z.enum(['match', 'no_match']) });
export const RegistryRequestSchema = z.strictObject({
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  identity: IdentityInputSchema,
  registrationYear: YearSchema, // Phase 5a: required (every tier restarts together)
});
export const RegistryResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({
    applicationId: UuidSchema,
    status: z.literal('rejected'),
    statewideId: z.null(),
    reason: StateRejectReasonSchema,
  }),
  z.strictObject({
    applicationId: UuidSchema,
    status: z.literal('pending_federal'),
    statewideId: StatewideIdSchema,
    reason: z.null(),
  }),
  z.strictObject({
    applicationId: UuidSchema,
    status: z.literal('registered'),
    statewideId: StatewideIdSchema,
    reason: z.null(),
  }),
  z.strictObject({
    applicationId: UuidSchema,
    status: z.literal('pending_review'),
    statewideId: StatewideIdSchema,
    reason: ReviewReasonSchema,
  }),
]);
export const SyncPageQuerySchema = z.strictObject({
  after: z.coerce.number().pipe(z.int().min(0)).default(0),
  limit: z.coerce.number().pipe(z.int().min(1).max(500)).default(200),
});
const EventBase = {
  id: z.int().min(1),
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  statewideId: StatewideIdSchema,
  at: IsoTimestampSchema,
};
export const RegistryEventSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...EventBase, status: z.literal('pending_federal'), reason: z.null() }),
  z.strictObject({ ...EventBase, status: z.literal('registered'), reason: z.null() }),
  z.strictObject({ ...EventBase, status: z.literal('pending_review'), reason: ReviewReasonSchema }),
]);
export const RegistryEventsResponseSchema = z.strictObject({
  stateId: TierIdSchema,
  countyId: TierIdSchema, // = the requesting county
  events: z.array(RegistryEventSchema).max(500), // id ascending
});

// ---- state -> federal (tier-signed); no PII ----
export const FingerprintRequestSchema = z.strictObject({
  stateId: TierIdSchema,
  statewideId: StatewideIdSchema,
  fp: B64u32Schema,
  /** HMAC-SHA256(K_states, lp("vs/fp-keycheck/v1")): lets federal see that all states share K_states. */
  keyCheck: B64u32Schema,
  registrationYear: YearSchema, // Phase 5a: fingerprints match only within one year
});
export const FingerprintResponseSchema = z.strictObject({
  statewideId: StatewideIdSchema,
  status: z.enum(['clear', 'duplicate']),
});
export const FingerprintFlagSchema = z.strictObject({
  id: z.int().min(1),
  statewideId: StatewideIdSchema,
  matchedStateId: TierIdSchema,
  at: IsoTimestampSchema,
});
export const FingerprintFlagsResponseSchema = z.strictObject({
  stateId: TierIdSchema, // = the requesting state
  flags: z.array(FingerprintFlagSchema).max(500), // id ascending
});

export type StatusToken = z.infer<typeof StatusTokenSchema>;
export type ApplicationStatus = z.infer<typeof ApplicationStatusSchema>;
export type RegistrarRejectReason = z.infer<typeof RegistrarRejectReasonSchema>;
export type StateRejectReason = z.infer<typeof StateRejectReasonSchema>;
export type ReviewReason = z.infer<typeof ReviewReasonSchema>;
export type ApplicationReason = z.infer<typeof ApplicationReasonSchema>;
export type ApplicationRequest = z.infer<typeof ApplicationRequestSchema>;
export type ApplicationCreated = z.infer<typeof ApplicationCreatedSchema>;
export type ApplicationStatusView = z.infer<typeof ApplicationStatusViewSchema>;
export type EnrollmentSummary = z.infer<typeof EnrollmentSummarySchema>;
export type RegistrarApplication = z.infer<typeof RegistrarApplicationSchema>;
export type RegistrarQueue = z.infer<typeof RegistrarQueueSchema>;
export type RejectRequest = z.infer<typeof RejectRequestSchema>;
export type RecoveryRequest = z.infer<typeof RecoveryRequestSchema>;
export type RegistrarCodeRequest = z.infer<typeof RegistrarCodeRequestSchema>;
export type EnrollmentCodeIssue = z.infer<typeof EnrollmentCodeIssueSchema>;
export type RegistrarActionResponse = z.infer<typeof RegistrarActionResponseSchema>;
export type VoterRegistrationView = z.infer<typeof VoterRegistrationViewSchema>;
export type AccountKind = z.infer<typeof AccountKindSchema>;
export type ApplicationRegistrationView = z.infer<typeof ApplicationRegistrationViewSchema>;
export type VoterRegistrationsView = z.infer<typeof VoterRegistrationsViewSchema>;
export type RecoverAccountOutcome = z.infer<typeof RecoverAccountOutcomeSchema>;
export type RecoverAccountResponse = z.infer<typeof RecoverAccountResponseSchema>;
export type DmvVerifyRequest = z.infer<typeof DmvVerifyRequestSchema>;
export type DmvVerifyResponse = z.infer<typeof DmvVerifyResponseSchema>;
export type RegistryRequest = z.infer<typeof RegistryRequestSchema>;
export type RegistryResponse = z.infer<typeof RegistryResponseSchema>;
export type SyncPageQuery = z.infer<typeof SyncPageQuerySchema>;
export type RegistryEvent = z.infer<typeof RegistryEventSchema>;
export type RegistryEventsResponse = z.infer<typeof RegistryEventsResponseSchema>;
export type FingerprintRequest = z.infer<typeof FingerprintRequestSchema>;
export type FingerprintResponse = z.infer<typeof FingerprintResponseSchema>;
export type FingerprintFlag = z.infer<typeof FingerprintFlagSchema>;
export type FingerprintFlagsResponse = z.infer<typeof FingerprintFlagsResponseSchema>;
