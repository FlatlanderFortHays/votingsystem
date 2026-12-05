// The enrollment passphrase next to a code (DESIGN 6, 15): the "Your passphrase" field, and the
// hook both code pages use to enroll a voter's code with it (the Registration step's passkey form,
// the recovery step and /vote/enroll). The field shows for a 16-character code (a letter: always
// bound to a passphrase) or once the county said this code needs one, and never for a code the
// county said needs none. The key is re-derived and the county's one-time challenge signed in a Web
// Worker; the lines below the form name each check as it happens. The passphrase lives only in
// this component's memory and is cleared after use (once an attempt signed a proof with it,
// whatever failed next: keepPassphraseAfterFailure); it is never stored, logged or sent.
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import {
  normalizePassphrase,
  parseEnrollmentCode,
  type PasskeyRegisterVerifyResponse,
  type RegistrationResponseJson,
  type WebAuthnCreationOptionsJson,
} from '@vs/shared';
import { ApiError, type ApiClient } from '../lib/api.js';
import {
  codeNeedsPassphrase,
  enrollSteps,
  enrollWithCode,
  keepPassphraseAfterFailure,
  PassphraseNeededError,
  type EnrollStage,
} from '../lib/enroll.js';
import {
  PASSPHRASE_CHECKING,
  PASSPHRASE_ENTRY_EMPTY,
  PASSPHRASE_ENTRY_LIMIT_HINT,
  PASSPHRASE_ENTRY_MISMATCH,
  PASSPHRASE_PROOF_NOTE,
} from '../lib/passphrase.js';
import { provePassphraseOffThread } from '../lib/passphrase-runner.js';
import { ProgressSteps } from './ProgressSteps.js';

/** The error is shown at the passphrase field (not as an alert): none typed, or the county said
 *  this code needs one. */
export function isPassphraseEntryError(err: unknown): boolean {
  return (
    err instanceof PassphraseNeededError ||
    (err instanceof ApiError && err.code === 'passphrase_required')
  );
}

export function PassphraseEntry({
  value,
  onChange,
  error,
  hint,
  disabled,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  error: string | null;
  hint?: string;
  disabled: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const id = useId();
  const [show, setShow] = useState(false);
  const limit = error === PASSPHRASE_ENTRY_MISMATCH;
  const describedBy = [
    hint !== undefined ? `${id}-hint` : null,
    error !== null ? `${id}-err` : null,
    limit ? `${id}-limit` : null,
  ]
    .filter((x): x is string => x !== null)
    .join(' ');
  return (
    <div className="passphrase-entry">
      <div className="field">
        <label htmlFor={`${id}-pass`}>Your passphrase</label>
        <input
          id={`${id}-pass`}
          ref={inputRef}
          type={show ? 'text' : 'password'}
          autoComplete="current-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={value}
          disabled={disabled}
          aria-invalid={error !== null}
          aria-describedby={describedBy.length > 0 ? describedBy : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
        {hint !== undefined && (
          <p className="hint" id={`${id}-hint`}>
            {hint}
          </p>
        )}
        {error !== null && (
          <p className="field-error" id={`${id}-err`}>
            {error}
          </p>
        )}
        {limit && (
          <p className="hint" id={`${id}-limit`}>
            {PASSPHRASE_ENTRY_LIMIT_HINT}
          </p>
        )}
      </div>
      <div className="checkbox">
        <input
          id={`${id}-show`}
          type="checkbox"
          checked={show}
          onChange={(e) => setShow(e.target.checked)}
        />
        <label htmlFor={`${id}-show`}>Show passphrase</label>
      </div>
    </div>
  );
}

type Api = Pick<
  ApiClient,
  'passkeyRegisterOptions' | 'passkeyRegisterVerify' | 'passphraseChallenge'
>;

/**
 * A voter's code enrollment with the passphrase: the field's value and error, whether it shows for
 * a code, the stage lines, and `enroll`. `enroll` rethrows every error after updating the field:
 * callers skip their own alert for isPassphraseEntryError (the field says it).
 */
export function usePassphraseEnrollment() {
  const [passphrase, setPassphraseRaw] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The county's answer for one code (canonical): it needs the passphrase or not.
  const [answer, setAnswer] = useState<{ code: string; required: boolean } | null>(null);
  const [stage, setStage] = useState<EnrollStage | 'done' | null>(null);
  const [usedPassphrase, setUsedPassphrase] = useState(false);
  const [failed, setFailed] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [, setFocusTick] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // The field takes the focus once it can: while the form is busy it is disabled, and focus() on
  // a disabled input does nothing (an empty passphrase is refused in the same render that
  // disables the form). Checked after every render until it worked.
  const wantFocus = useRef(false);
  useEffect(() => {
    const el = inputRef.current;
    if (!wantFocus.current || el === null || el.disabled) return;
    wantFocus.current = false;
    el.focus();
  });

  const setPassphrase = (v: string) => {
    setPassphraseRaw(v);
    setError(null);
  };

  const shows = (typed: string): boolean => {
    const canonical = parseEnrollmentCode(typed);
    if (canonical !== null && answer !== null && answer.code === canonical) return answer.required;
    return codeNeedsPassphrase(typed);
  };

  const askForIt = (message: string) => {
    setError(message);
    wantFocus.current = true;
    setFocusTick((n) => n + 1); // a render, so the effect above runs
  };

  const enroll = async (
    api: Api,
    tierId: string,
    typed: string,
    create: (options: WebAuthnCreationOptionsJson) => Promise<RegistrationResponseJson>,
  ): Promise<PasskeyRegisterVerifyResponse> => {
    const canonical = parseEnrollmentCode(typed);
    if (shows(typed) && normalizePassphrase(passphrase) === '') {
      askForIt(PASSPHRASE_ENTRY_EMPTY);
      throw new PassphraseNeededError(); // nothing sent
    }
    setError(null);
    setFailed(false);
    setUsedPassphrase(false);
    setStage(null);
    let last: EnrollStage | null = null;
    let reachedProof = false;
    try {
      const result = await enrollWithCode(api, tierId, typed, create, {
        audience: 'voter',
        passphrase,
        prove: provePassphraseOffThread,
        onStage: (s) => {
          if (s === 'passphrase') reachedProof = true;
          if (canonical !== null && s === 'passphrase') {
            setAnswer({ code: canonical, required: true });
            setUsedPassphrase(true);
          }
          if (canonical !== null && s === 'options' && last === 'challenge') {
            setAnswer({ code: canonical, required: false });
          }
          last = s;
          setStage(s);
        },
        onProgress: (f) => setProgress(f),
      });
      setStage('done');
      setPassphraseRaw(''); // used: never kept
      return result;
    } catch (err) {
      setFailed(true);
      // Used once (a proof was signed with it), or refused, or the code is dead: cleared.
      if (!keepPassphraseAfterFailure(reachedProof, err)) setPassphraseRaw('');
      if (isPassphraseEntryError(err)) {
        if (canonical !== null) setAnswer({ code: canonical, required: true });
        askForIt(PASSPHRASE_ENTRY_EMPTY);
      } else if (err instanceof ApiError && err.code === 'passphrase_mismatch') {
        askForIt(PASSPHRASE_ENTRY_MISMATCH);
      }
      throw err;
    } finally {
      setProgress(null);
    }
  };

  return {
    passphrase,
    setPassphrase,
    error,
    inputRef,
    shows,
    enroll,
    /** While the browser derives the key: "Checking your passphrase…" and 0..1. */
    checking: stage === 'passphrase' ? { text: PASSPHRASE_CHECKING, progress } : null,
    steps: (county: string) =>
      usedPassphrase && stage !== null ? enrollSteps(stage, county, failed) : null,
  };
}

export type PassphraseEnrollment = ReturnType<typeof usePassphraseEnrollment>;

/** The field, the note naming the measure, the progress while checking, and the stage lines. */
export function PassphraseEnrollFields({
  p,
  typed,
  county,
  disabled,
  hint,
}: {
  p: PassphraseEnrollment;
  typed: string;
  county: string;
  disabled: boolean;
  hint?: string;
}) {
  const steps = p.steps(county);
  return (
    <>
      {p.shows(typed) && (
        <>
          <PassphraseEntry
            value={p.passphrase}
            onChange={p.setPassphrase}
            error={p.error}
            disabled={disabled}
            inputRef={p.inputRef}
            {...(hint !== undefined ? { hint } : {})}
          />
          <p className="hint passphrase-measure">{PASSPHRASE_PROOF_NOTE}</p>
        </>
      )}
      <div role="status" className="passphrase-progress">
        {p.checking !== null && (
          <>
            <p>{p.checking.text}</p>
            {p.checking.progress !== null && (
              <progress
                max={1}
                value={p.checking.progress}
                aria-label="Passphrase check progress"
              />
            )}
          </>
        )}
      </div>
      {steps !== null && <ProgressSteps steps={steps} ariaLabel="Passphrase checks" />}
    </>
  );
}
