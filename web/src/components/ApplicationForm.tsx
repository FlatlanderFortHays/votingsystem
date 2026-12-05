// The voter registration application (moved from the old Register page into the Register to vote
// flow, site restructure A4.7; Phase 5a: the voting wizard's "Your details" step): the
// sample-identity picker, the eight identity fields with their validation, and the submit. Two
// modes: `onSubmitted` submits the application to the county and hands back only the county's
// answer; `onDetails` hands the validated details to the wizard, which submits them at its DMV
// check-in step. Either way the personal details are cleared from the form afterwards. The
// enrollment passphrase: the wizard adds its passphrase fields (`extraFields`, inside the same form,
// before the buttons) and checks them (`beforeSubmit`); its `onDetails` may be asynchronous (the
// passphrase key is made in this browser first) and the details are kept when it answers false.
import { useId, useMemo, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import {
  IDENTITY_FIELDS,
  IdentityInputSchema,
  type ApplicationCreated,
  type IdentityInput,
} from '@vs/shared';
import type { SampleKind } from '@vs/identities';
import { useApp } from '../app-context.js';
import { ErrorAlert } from '../components.js';
import { describeError } from '../lib/messages.js';
import {
  availableSampleKinds,
  pickSampleIdentity,
  randomSampleIndex,
  SAMPLE_KINDS,
} from '../lib/samples.js';

type Field = (typeof IDENTITY_FIELDS)[number];
type FormState = Record<Field, string>;

interface FieldSpec {
  name: Field;
  label: string;
  hint: string;
  autoComplete: string;
  type?: 'text' | 'date';
  inputMode?: 'text' | 'numeric';
  maxLength?: number;
}

const FIELD_SPECS: readonly FieldSpec[] = [
  {
    name: 'givenName',
    label: 'Given name',
    hint: 'Letters, spaces, apostrophes, periods and hyphens.',
    autoComplete: 'given-name',
    maxLength: 60,
  },
  {
    name: 'familyName',
    label: 'Family name',
    hint: 'Letters, spaces, apostrophes, periods and hyphens.',
    autoComplete: 'family-name',
    maxLength: 60,
  },
  {
    name: 'dateOfBirth',
    label: 'Date of birth',
    hint: 'A valid date.',
    autoComplete: 'bday',
    type: 'date',
  },
  {
    name: 'addressLine1',
    label: 'Street address',
    hint: 'Letters, digits, spaces and . , # / - only.',
    autoComplete: 'address-line1',
    maxLength: 100,
  },
  {
    name: 'city',
    label: 'City',
    hint: 'Letters, spaces, apostrophes, periods and hyphens.',
    autoComplete: 'address-level2',
    maxLength: 60,
  },
  {
    name: 'postalCode',
    label: 'Postal code',
    hint: 'Five digits.',
    autoComplete: 'postal-code',
    inputMode: 'numeric',
    maxLength: 5,
  },
  {
    name: 'licenceNumber',
    label: 'Driver licence number',
    hint: 'Two letters followed by eight digits.',
    autoComplete: 'off',
    maxLength: 10,
  },
  {
    name: 'ssn4',
    label: 'Last four digits of SSN',
    hint: 'Four digits.',
    autoComplete: 'off',
    inputMode: 'numeric',
    maxLength: 4,
  },
];

const EMPTY_FORM: FormState = {
  givenName: '',
  familyName: '',
  dateOfBirth: '',
  addressLine1: '',
  city: '',
  postalCode: '',
  licenceNumber: '',
  ssn4: '',
};

export function ApplicationForm({
  countyId,
  onSubmitted,
  onDetails,
  headingRef,
  title = 'Application',
  submitLabel = 'Submit application',
  busyLabel = 'Submitting…',
  samples = true,
  extraFields,
  beforeSubmit,
}: {
  countyId: string;
  onSubmitted?: (created: ApplicationCreated) => void;
  /** The wizard's mode: the validated details, nothing sent yet. A promise answering false keeps
   *  the details in the form (nothing went anywhere). */
  onDetails?: (identity: IdentityInput) => void | Promise<boolean>;
  /** Rendered inside the form, after the identity fields and before the buttons. */
  extraFields?: ReactNode;
  /** Runs on every submit, whether or not the identity fields are valid, with the typed names
   *  (`focus`: no identity error takes the focus first); false keeps everything (it shows its own
   *  errors), so every field's error shows at once. */
  beforeSubmit?: (names: { givenName: string; familyName: string }, focus: boolean) => boolean;
  busyLabel?: string;
  /** The flow moves focus here when it returns to the form. */
  headingRef?: RefObject<HTMLHeadingElement | null>;
  title?: string;
  submitLabel?: string;
  /** Offer "Use a sample identity" (default). Passkey recovery passes false: the samples are
   *  shared by every visitor, so a random one there would recover someone else's account. */
  samples?: boolean;
}) {
  const { cfg, api } = useApp();
  const formId = useId();
  const kinds = useMemo(() => availableSampleKinds(cfg, countyId), [cfg, countyId]);
  const [kind, setKind] = useState<SampleKind>('regular');
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState<string | null>(null);

  const set = (name: Field, value: string) => {
    setForm((f) => ({ ...f, [name]: name === 'licenceNumber' ? value.toUpperCase() : value }));
    setFieldErrors((e) => ({ ...e, [name]: undefined }));
  };

  const fillSample = () => {
    const identity = pickSampleIdentity(cfg, countyId, kind, randomSampleIndex());
    if (identity === null) return;
    setForm({ ...identity });
    setFieldErrors({});
    setError(null);
  };

  const submit = async () => {
    setError(null);
    const candidate: Record<Field, string> = { ...form };
    for (const f of IDENTITY_FIELDS) candidate[f] = candidate[f].trim();
    const parsed = IdentityInputSchema.safeParse(candidate);
    // The extra fields' own check runs either way, so their errors show with the identity's.
    const extraOk =
      beforeSubmit === undefined ||
      beforeSubmit(
        { givenName: candidate.givenName, familyName: candidate.familyName },
        parsed.success,
      );
    if (!parsed.success) {
      const errs: Partial<Record<Field, string>> = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        const spec = FIELD_SPECS.find((s) => s.name === field);
        if (spec !== undefined && errs[spec.name] === undefined) {
          errs[spec.name] = form[spec.name].trim() === '' ? 'Required.' : spec.hint;
        }
      }
      setFieldErrors(errs);
      setError('Please correct the highlighted fields.');
      return;
    }
    if (!extraOk) {
      setError('Please correct the highlighted fields.');
      return;
    }
    if (onDetails !== undefined) {
      const answer = onDetails(parsed.data satisfies IdentityInput);
      if (answer instanceof Promise && !(await answer)) return; // kept: nothing went anywhere
      setForm(EMPTY_FORM); // the wizard holds them in memory until its check-in step
      return;
    }
    try {
      const result = await api.submitApplication(countyId, parsed.data satisfies IdentityInput);
      setForm(EMPTY_FORM); // do not keep personal details around after submitting
      onSubmitted?.(result);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const [submitting, setSubmitting] = useState(false);
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    void submit().finally(() => setSubmitting(false));
  };

  return (
    <section aria-labelledby={`${formId}-title`} className="panel">
      <h2 id={`${formId}-title`} ref={headingRef} tabIndex={-1}>
        {title}
      </h2>

      {samples && (
        <fieldset className="sample">
          <legend>Use a sample identity</legend>
          <p className="hint">
            Fills the form with a made-up person from the simulated state DMV, so the registrar's
            DMV check will match.
          </p>
          <div className="inline-fields">
            <div className="field">
              <label htmlFor={`${formId}-kind`}>Kind of sample</label>
              <select
                id={`${formId}-kind`}
                value={kinds.includes(kind) ? kind : 'regular'}
                onChange={(e) => setKind(e.target.value as SampleKind)}
              >
                {SAMPLE_KINDS.filter((k) => kinds.includes(k.kind)).map((k) => (
                  <option key={k.kind} value={k.kind}>
                    {k.label}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" className="button-secondary" onClick={fillSample}>
              Use a sample identity
            </button>
          </div>
        </fieldset>
      )}

      <form onSubmit={onSubmit} noValidate>
        <div className="form-grid">
          {FIELD_SPECS.map((spec) => {
            const id = `${formId}-${spec.name}`;
            const err = fieldErrors[spec.name];
            return (
              <div className="field" key={spec.name}>
                <label htmlFor={id}>{spec.label}</label>
                <input
                  id={id}
                  name={spec.name}
                  type={spec.type ?? 'text'}
                  inputMode={spec.inputMode}
                  maxLength={spec.maxLength}
                  autoComplete={spec.autoComplete}
                  spellCheck={false}
                  value={form[spec.name]}
                  aria-invalid={err !== undefined}
                  aria-describedby={err !== undefined ? `${id}-err` : undefined}
                  onChange={(e) => set(spec.name, e.target.value)}
                />
                {err !== undefined && (
                  <p className="field-error" id={`${id}-err`}>
                    {err}
                  </p>
                )}
              </div>
            );
          })}
        </div>
        {extraFields}
        <ErrorAlert message={error} />
        <div className="actions">
          <button type="submit" disabled={submitting} aria-busy={submitting}>
            {submitting ? busyLabel : submitLabel}
          </button>
        </div>
      </form>
    </section>
  );
}
