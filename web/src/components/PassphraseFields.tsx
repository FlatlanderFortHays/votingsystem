// The enrollment passphrase on the voting wizard's "Your details" step (DESIGN 5, 15): choose a
// passphrase and type it again, with the rule hint, a strength line, the errors next to each
// field, and the visible explanation of the measure. Controlled by the details step, which turns
// the passphrase into a key in a Web Worker on submit (the progress shows here) and then clears
// both fields. Nothing here stores, logs or sends the passphrase.
import { useId, useState, type RefObject } from 'react';
import { PASSPHRASE_RULE_HINT } from '@vs/shared';
import {
  PASSPHRASE_MEASURE,
  PASSPHRASE_NOTE,
  PASSPHRASE_PREPARING,
  PASSPHRASE_RECOVER_NOTE,
  passphraseLegend,
  strengthLine,
  type PassphraseFieldErrors,
} from '../lib/passphrase.js';

function describedBy(...ids: (string | false | null | undefined)[]): string | undefined {
  const list = ids.filter((x): x is string => typeof x === 'string' && x.length > 0);
  return list.length === 0 ? undefined : list.join(' ');
}

export function PassphraseFields({
  mode,
  passphrase,
  confirm,
  onChange,
  errors,
  progress,
  failure,
  disabled,
  passphraseRef,
}: {
  mode: 'register' | 'recover';
  passphrase: string;
  confirm: string;
  onChange: (next: { passphrase: string; confirm: string }) => void;
  errors: PassphraseFieldErrors;
  /** 0..1 while the key is being made, else null. */
  progress: number | null;
  /** The key could not be made (everything typed is kept). */
  failure: string | null;
  disabled: boolean;
  passphraseRef: RefObject<HTMLInputElement | null>;
}) {
  const id = useId();
  const [show, setShow] = useState(false);
  const strength = strengthLine(passphrase);
  const ids = {
    hint: `${id}-hint`,
    strength: `${id}-strength`,
    err: `${id}-err`,
    confirmErr: `${id}-confirm-err`,
    note: `${id}-note`,
  };
  return (
    <fieldset className="passphrase-fields">
      <legend>{passphraseLegend(mode)}</legend>
      <p className="hint" id={ids.hint}>
        {PASSPHRASE_RULE_HINT}
      </p>
      <div className="field">
        <label htmlFor={`${id}-pass`}>Passphrase</label>
        <input
          id={`${id}-pass`}
          ref={passphraseRef}
          type={show ? 'text' : 'password'}
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={passphrase}
          disabled={disabled}
          aria-invalid={errors.passphrase !== null}
          aria-describedby={describedBy(
            ids.hint,
            strength !== null && ids.strength,
            errors.passphrase !== null && ids.err,
          )}
          onChange={(e) => onChange({ passphrase: e.target.value, confirm })}
        />
        {strength !== null && (
          <p className="hint passphrase-strength" id={ids.strength}>
            {strength}
          </p>
        )}
        {errors.passphrase !== null && (
          <p className="field-error" id={ids.err}>
            {errors.passphrase}
          </p>
        )}
      </div>
      <div className="field">
        <label htmlFor={`${id}-confirm`}>Type it again</label>
        <input
          id={`${id}-confirm`}
          type={show ? 'text' : 'password'}
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={confirm}
          disabled={disabled}
          aria-invalid={errors.confirm !== null}
          aria-describedby={describedBy(errors.confirm !== null && ids.confirmErr)}
          onChange={(e) => onChange({ passphrase, confirm: e.target.value })}
        />
        {errors.confirm !== null && (
          <p className="field-error" id={ids.confirmErr}>
            {errors.confirm}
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
      <p id={ids.note}>{mode === 'recover' ? PASSPHRASE_RECOVER_NOTE : PASSPHRASE_NOTE}</p>
      <p className="hint passphrase-measure">{PASSPHRASE_MEASURE}</p>
      <div role="status" className="passphrase-progress">
        {progress !== null && (
          <>
            <p>{PASSPHRASE_PREPARING}</p>
            <progress max={1} value={progress} aria-label="Passphrase key progress" />
          </>
        )}
      </div>
      {failure !== null && (
        <p className="field-error" role="alert">
          {failure}
        </p>
      )}
    </fieldset>
  );
}
