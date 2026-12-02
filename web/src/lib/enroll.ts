// Creating a passkey with a one-time code from a registrar (an enrollment or recovery code) or from
// Become a registrar / Become election admin (site restructure A6). Used by the Register to vote
// flow and both code enrollment pages. Pure: it must not import @simplewebauthn/browser, so the
// passkey creator is injected and web/test covers this under plain Node. The code is never stored
// or logged: it goes once to the tier's /passkeys/register/options.
import {
  parseEnrollmentCode,
  type PasskeyRegisterVerifyResponse,
  type RegistrationResponseJson,
  type WebAuthnCreationOptionsJson,
} from '@vs/shared';
import type { ApiClient } from './api.js';
import { formatEnrollmentCodeInput } from './codes.js';

export const ENROLLMENT_CODE_FORMAT_MESSAGE =
  'Enter the 12-character code exactly as the registrar gave it (XXXX-XXXX-XXXX).';

/** The typed code is not a well-formed enrollment code (nothing was sent). */
export class EnrollmentCodeFormatError extends Error {
  constructor() {
    super(ENROLLMENT_CODE_FORMAT_MESSAGE);
    this.name = 'EnrollmentCodeFormatError';
  }
}

/**
 * parseEnrollmentCode(typed) null -> EnrollmentCodeFormatError (no API call); else the tier's
 * register options for the formatted code, the device's new passkey, and the tier's verification.
 * API and device errors propagate unchanged.
 */
export async function enrollWithCode(
  api: Pick<ApiClient, 'passkeyRegisterOptions' | 'passkeyRegisterVerify'>,
  tierId: string,
  typed: string,
  create: (options: WebAuthnCreationOptionsJson) => Promise<RegistrationResponseJson>,
): Promise<PasskeyRegisterVerifyResponse> {
  const canonical = parseEnrollmentCode(typed);
  if (canonical === null) throw new EnrollmentCodeFormatError();
  const { challengeId, options } = await api.passkeyRegisterOptions(tierId, {
    enrollmentCode: formatEnrollmentCodeInput(canonical),
  });
  const response = await create(options);
  return api.passkeyRegisterVerify(tierId, challengeId, response);
}
