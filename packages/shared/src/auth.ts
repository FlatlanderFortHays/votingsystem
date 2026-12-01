// Passkey enrollment, login and session wire shapes (DESIGN 6). Browser-safe (zod only).
import { z } from 'zod';
import {
  B64u32Schema,
  b64uString,
  BoardSeqSchema,
  IsoTimestampSchema,
  TierIdSchema,
  UuidSchema,
} from './primitives.js';

export const PrincipalRoleSchema = z.enum(['voter', 'registrar', 'admin']);
export const EnrollmentPurposeSchema = z.enum([
  'initial',
  'recovery',
  'registrar_bootstrap',
  'admin_bootstrap',
]);
export const CredentialEnrollViaSchema = z.enum([
  'enrollment_code',
  'recovery_code',
  'bootstrap_code',
  'session',
]);
export const CredentialRevokeReasonSchema = z.enum(['recovery', 'admin']);
export const SessionTokenSchema = B64u32Schema; // 32 random bytes, base64url
export const CredentialIdSchema = b64uString(22, 1366); // >= 16 bytes
export const PrincipalLabelSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);

// purpose of the code that started an enrollment -> board `via`
export const VIA_FOR_PURPOSE = {
  initial: 'enrollment_code',
  recovery: 'recovery_code',
  registrar_bootstrap: 'bootstrap_code',
  admin_bootstrap: 'bootstrap_code',
} as const;

// What the server sends; the browser hands `options` to @simplewebauthn/browser unchanged.
export const WebAuthnCreationOptionsJsonSchema = z.looseObject({
  challenge: b64uString(43, 43),
  rp: z.looseObject({ name: z.string(), id: z.string().optional() }),
  user: z.looseObject({ id: b64uString(1, 86), name: z.string(), displayName: z.string() }),
});
export const WebAuthnRequestOptionsJsonSchema = z.looseObject({ challenge: b64uString(43, 43) });

// What @simplewebauthn/browser returns (unknown keys are stripped, not rejected).
export const RegistrationResponseJsonSchema = z.object({
  id: CredentialIdSchema,
  rawId: CredentialIdSchema,
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: b64uString(1, 8192),
    attestationObject: b64uString(1, 65536),
    authenticatorData: b64uString(1, 65536).optional(),
    transports: z.array(z.string().max(32)).max(10).optional(),
    publicKeyAlgorithm: z.int().optional(),
    publicKey: b64uString(1, 8192).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()),
});
export const AuthenticationResponseJsonSchema = z.object({
  id: CredentialIdSchema,
  rawId: CredentialIdSchema,
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: b64uString(1, 8192),
    authenticatorData: b64uString(50, 8192),
    signature: b64uString(1, 2048),
    userHandle: b64uString(1, 86).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()),
});

export const PasskeyRegisterOptionsRequestSchema = z.union([
  z.strictObject({ enrollmentCode: z.string().min(1).max(32) }),
  z.strictObject({}), // session flow: Authorization: Bearer <token>
]);
export const PasskeyRegisterOptionsResponseSchema = z.strictObject({
  challengeId: UuidSchema,
  role: PrincipalRoleSchema,
  via: CredentialEnrollViaSchema,
  options: WebAuthnCreationOptionsJsonSchema,
});
export const PasskeyRegisterVerifyRequestSchema = z.strictObject({
  challengeId: UuidSchema,
  response: RegistrationResponseJsonSchema,
});
export const PasskeyRegisterVerifyResponseSchema = z.strictObject({
  credentialId: CredentialIdSchema,
  role: PrincipalRoleSchema,
  via: CredentialEnrollViaSchema,
  boardSeq: BoardSeqSchema,
});
export const LoginOptionsRequestSchema = z.strictObject({});
export const LoginOptionsResponseSchema = z.strictObject({
  challengeId: UuidSchema,
  options: WebAuthnRequestOptionsJsonSchema,
});
export const LoginVerifyRequestSchema = z.strictObject({
  challengeId: UuidSchema,
  response: AuthenticationResponseJsonSchema,
});
export const SessionViewSchema = z.strictObject({
  role: PrincipalRoleSchema,
  countyId: TierIdSchema,
  label: PrincipalLabelSchema,
  createdAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema, // absolute
  idleExpiresAt: IsoTimestampSchema,
});
export const LoginVerifyResponseSchema = z.strictObject({
  token: SessionTokenSchema,
  session: SessionViewSchema,
});
export const PasskeyViewSchema = z.strictObject({
  credentialId: CredentialIdSchema,
  createdAt: IsoTimestampSchema,
  lastUsedAt: IsoTimestampSchema.nullable(),
  deviceType: z.enum(['singleDevice', 'multiDevice']),
  backedUp: z.boolean(),
  transports: z.array(z.string().max(32)).max(10),
});
export const PasskeyListSchema = z.strictObject({ passkeys: z.array(PasskeyViewSchema).max(10) });
export const EmptyRequestSchema = z.strictObject({});
export const OkSchema = z.strictObject({ ok: z.literal(true) });

export type PrincipalRole = z.infer<typeof PrincipalRoleSchema>;
export type EnrollmentPurpose = z.infer<typeof EnrollmentPurposeSchema>;
export type CredentialEnrollVia = z.infer<typeof CredentialEnrollViaSchema>;
export type CredentialRevokeReason = z.infer<typeof CredentialRevokeReasonSchema>;
export type SessionView = z.infer<typeof SessionViewSchema>;
export type PasskeyView = z.infer<typeof PasskeyViewSchema>;
export type WebAuthnCreationOptionsJson = z.infer<typeof WebAuthnCreationOptionsJsonSchema>;
export type WebAuthnRequestOptionsJson = z.infer<typeof WebAuthnRequestOptionsJsonSchema>;
export type RegistrationResponseJson = z.infer<typeof RegistrationResponseJsonSchema>;
export type AuthenticationResponseJson = z.infer<typeof AuthenticationResponseJsonSchema>;
export type PasskeyRegisterOptionsRequest = z.infer<typeof PasskeyRegisterOptionsRequestSchema>;
export type PasskeyRegisterOptionsResponse = z.infer<typeof PasskeyRegisterOptionsResponseSchema>;
export type PasskeyRegisterVerifyRequest = z.infer<typeof PasskeyRegisterVerifyRequestSchema>;
export type PasskeyRegisterVerifyResponse = z.infer<typeof PasskeyRegisterVerifyResponseSchema>;
export type LoginOptionsRequest = z.infer<typeof LoginOptionsRequestSchema>;
export type LoginOptionsResponse = z.infer<typeof LoginOptionsResponseSchema>;
export type LoginVerifyRequest = z.infer<typeof LoginVerifyRequestSchema>;
export type LoginVerifyResponse = z.infer<typeof LoginVerifyResponseSchema>;
export type PasskeyList = z.infer<typeof PasskeyListSchema>;
export type EmptyRequest = z.infer<typeof EmptyRequestSchema>;
export type Ok = z.infer<typeof OkSchema>;
