import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  IDENTITY_FIELDS,
  IdentityInputSchema,
  type ApplicationCreated,
  type ApplicationStatusView,
  type IdentityInput,
  type SimMyCodeResponse,
} from '@vs/shared';
import type { SampleKind } from '@vs/identities';
import { useApp } from '../app-context.js';
import {
  Alert,
  AsyncButton,
  CopyButton,
  CountySelect,
  ErrorAlert,
  NotDeployedNotice,
  PageTitle,
  formatRemaining,
  formatTime,
  useCounty,
  useNow,
  useTierDeployed,
} from '../components.js';
import { Link } from '../router.js';
import { joinStatusCode, splitStatusCode } from '../lib/codes.js';
import {
  describeError,
  reasonHint,
  reasonText,
  STATUS_EXPLANATIONS,
  STATUS_LABELS,
} from '../lib/messages.js';
import {
  availableSampleKinds,
  pickSampleIdentity,
  randomSampleIndex,
  SAMPLE_KINDS,
} from '../lib/samples.js';
import { ApiError } from '../lib/api.js';
import { createSimClient, type SimClient } from '../lib/sim.js';
import { loadApplications, saveApplication, type SavedApplication } from '../lib/storage.js';
import { countyName } from '../lib/tiers.js';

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

export function RegisterPage() {
  const { cfg, store, target } = useApp();
  const [countyId, setCountyId] = useCounty();
  const deployed = useTierDeployed(countyId);
  const [saved, setSaved] = useState<SavedApplication[]>(() => loadApplications(store));
  const sim = useMemo(() => createSimClient({ target }), [target]);
  const publicDemo = target.mode === 'production' && target.apiOrigin !== null;

  return (
    <>
      <PageTitle>Register to vote</PageTitle>
      <p className="lead">
        Apply at your county. A registrar will check your ID in person before approving the
        application. All identities in this simulation are made up.
      </p>
      {publicDemo && (
        <Alert tone="warning" title="Public demo">
          <p>
            Anyone can become a registrar here and read applications. Use a sample identity; never
            enter real personal details.
          </p>
        </Alert>
      )}
      <CountySelect value={countyId} onChange={setCountyId} label="Your county" />
      {deployed ? (
        <>
          <ApplicationForm
            key={countyId}
            countyId={countyId}
            countyLabel={countyName(cfg, countyId)}
            onSubmitted={(created) =>
              setSaved(
                saveApplication(store, {
                  countyId: created.countyId,
                  applicationId: created.applicationId,
                  statusToken: created.statusToken,
                }),
              )
            }
          />
          <StatusCheck countyId={countyId} saved={saved} sim={sim} />
        </>
      ) : (
        <NotDeployedNotice />
      )}
    </>
  );
}

function ApplicationForm({
  countyId,
  countyLabel,
  onSubmitted,
}: {
  countyId: string;
  countyLabel: string;
  onSubmitted: (created: ApplicationCreated) => void;
}) {
  const { cfg, api } = useApp();
  const formId = useId();
  const kinds = useMemo(() => availableSampleKinds(cfg, countyId), [cfg, countyId]);
  const [kind, setKind] = useState<SampleKind>('regular');
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ApplicationCreated | null>(null);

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
    try {
      const result = await api.submitApplication(countyId, parsed.data satisfies IdentityInput);
      setCreated(result);
      setForm(EMPTY_FORM); // do not keep personal details around after submitting
      onSubmitted(result);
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

  if (created !== null) {
    const code = joinStatusCode(created.applicationId, created.statusToken);
    return (
      <section aria-labelledby={`${formId}-done`} className="panel">
        <Alert tone="success" title="Application submitted">
          <p>
            {countyLabel} received your application on {formatTime(created.submittedAt)}. Bring your
            ID to the county registrar to have it approved.
          </p>
        </Alert>
        <h2 id={`${formId}-done`}>Your status code</h2>
        <p>
          Save this code now: <strong>it is shown only once</strong>. It lets you (or anyone you
          give it to) check the status of this application. It reveals no personal details. This
          browser tab also remembers it until you close the tab.
        </p>
        <dl className="details">
          <dt>Application id</dt>
          <dd className="mono">{created.applicationId}</dd>
          <dt>Status code</dt>
          <dd>
            <code className="code-block">{code}</code>
          </dd>
        </dl>
        <div className="actions">
          <CopyButton text={code} label="Copy status code" />
          <button type="button" className="button-secondary" onClick={() => setCreated(null)}>
            Start another application
          </button>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby={`${formId}-title`} className="panel">
      <h2 id={`${formId}-title`}>Application</h2>

      <fieldset className="sample">
        <legend>Use a sample identity</legend>
        <p className="hint">
          Fills the form with a made-up person from the simulated state DMV, so the registrar's DMV
          check will match.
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
        <ErrorAlert message={error} />
        <div className="actions">
          <button type="submit" disabled={submitting} aria-busy={submitting}>
            {submitting ? 'Submitting…' : 'Submit application'}
          </button>
        </div>
      </form>
    </section>
  );
}

/** The applicant's own enrollment code from the simulator (hosting spec 5.4); never stored. */
type MyCodeState =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'answer'; answer: SimMyCodeResponse }
  | { state: 'error'; message: string };

function myCodeErrorMessage(err: unknown): string {
  if (err instanceof ApiError && err.status === 404) {
    return (
      'The simulator could not confirm this application with the county, so it cannot show ' +
      'an enrollment code for it.'
    );
  }
  return `Your enrollment code could not be fetched: ${describeError(err)}`;
}

function StatusCheck({
  countyId,
  saved,
  sim,
}: {
  countyId: string;
  saved: SavedApplication[];
  sim: SimClient;
}) {
  const { cfg, api } = useApp();
  const id = useId();
  const [checkCounty, setCheckCounty] = useState(countyId);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ApplicationStatusView | null>(null);
  const [myCode, setMyCode] = useState<MyCodeState>({ state: 'idle' });
  // Only the newest check may write its answers (a slow one for another application is dropped).
  const generation = useRef(0);

  useEffect(() => setCheckCounty(countyId), [countyId]);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  const check = async (target: SavedApplication) => {
    const mine = ++generation.current;
    const current = () => mine === generation.current;
    setError(null);
    setResult(null);
    setMyCode({ state: 'idle' });
    let view: ApplicationStatusView;
    try {
      view = await api.applicationStatus(target.countyId, target.applicationId, target.statusToken);
    } catch (err) {
      if (current()) setError(describeError(err));
      return;
    }
    if (!current()) return;
    setResult(view);
    if (view.status !== 'registered' || !sim.available) return;
    // The status token goes to the simulator, which has the county verify it before it releases
    // the code it holds for this application. Nothing here is stored.
    setMyCode({ state: 'loading' });
    try {
      const answer = await sim.myCode({
        countyId: target.countyId,
        applicationId: target.applicationId,
        statusToken: target.statusToken,
      });
      if (current()) setMyCode({ state: 'answer', answer });
    } catch (err) {
      if (current()) setMyCode({ state: 'error', message: myCodeErrorMessage(err) });
    }
  };

  const checkPasted = async () => {
    const handle = splitStatusCode(code);
    if (handle === null) {
      setResult(null);
      setError('That is not a valid status code. Paste the whole code, including the dot.');
      return;
    }
    await check({ countyId: checkCounty, ...handle });
  };

  return (
    <section aria-labelledby={`${id}-title`} className="panel">
      <h2 id={`${id}-title`}>Check status</h2>
      {saved.length > 0 && (
        <>
          <h3>Applications from this tab</h3>
          <ul className="plain-list">
            {saved.map((a) => (
              <li key={a.applicationId} className="row">
                <span>
                  {countyName(cfg, a.countyId)} · application{' '}
                  <span className="mono">{a.applicationId.slice(0, 8)}…</span>
                </span>
                <AsyncButton
                  className="button-secondary"
                  onClick={() => check(a)}
                  busyLabel="Checking…"
                >
                  Check
                </AsyncButton>
              </li>
            ))}
          </ul>
          <h3>Or paste a status code</h3>
        </>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void checkPasted();
        }}
      >
        <CountySelect value={checkCounty} onChange={setCheckCounty} label="County you applied in" />
        <div className="field">
          <label htmlFor={`${id}-code`}>Status code</label>
          <input
            id={`${id}-code`}
            className="mono"
            value={code}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setCode(e.target.value)}
          />
        </div>
        <div className="actions">
          <button type="submit">Check status</button>
        </div>
      </form>
      <div aria-live="polite">
        <ErrorAlert message={error} />
        {result !== null && <StatusResult view={result} />}
        {result !== null && <MyCodeView state={myCode} />}
      </div>
    </section>
  );
}

function StatusResult({ view }: { view: ApplicationStatusView }) {
  const { cfg } = useApp();
  const reason = reasonText(view.reason);
  const hint = reasonHint(view.reason);
  const tone =
    view.status === 'registered' ? 'success' : view.status === 'rejected' ? 'error' : 'info';
  return (
    <Alert tone={tone === 'error' ? 'warning' : tone} title={STATUS_LABELS[view.status]}>
      <p>{STATUS_EXPLANATIONS[view.status]}</p>
      {reason !== null && <p>Reason: {reason}</p>}
      {hint !== null && <p>{hint}</p>}
      <p className="hint">
        {countyName(cfg, view.countyId)} · submitted {formatTime(view.submittedAt)} · last updated{' '}
        {formatTime(view.updatedAt)}
      </p>
      {view.status === 'registered' && (
        <p>
          Have your enrollment code?{' '}
          <Link to={`/enroll?county=${view.countyId}`}>Create your passkey</Link>.
        </p>
      )}
    </Alert>
  );
}

function MyCodeView({ state }: { state: MyCodeState }) {
  if (state.state === 'idle') return null;
  if (state.state === 'loading') return <p className="hint">Asking for your enrollment code…</p>;
  if (state.state === 'error') {
    return (
      <Alert tone="warning">
        <p>{state.message}</p>
      </Alert>
    );
  }
  const { answer } = state;
  if (answer.enrollmentCode === null) {
    return (
      <Alert tone="info" title="No enrollment code waiting">
        <p>
          No code is waiting for this application. Press Approve pending registrations in the{' '}
          <Link to="/">test controls on the home page</Link> to get one (a new code replaces an
          expired one), or ask a registrar.
        </p>
      </Alert>
    );
  }
  return <MyCodeShown countyId={answer.countyId} code={answer.enrollmentCode} />;
}

function MyCodeShown({
  countyId,
  code,
}: {
  countyId: string;
  code: { code: string; expiresAt: string };
}) {
  const now = useNow(1000);
  const left = Date.parse(code.expiresAt) - now;
  return (
    <Alert tone="success" title="Your enrollment code">
      <p className="my-code">
        <code className="mono sim-code-value">{code.code}</code>
        <CopyButton text={code.code} />
        <span className="hint countdown">
          {left > 0 ? `expires in ${formatRemaining(left)}` : 'expired'}
        </span>
      </p>
      <p>
        In a real election this code would arrive by mail at your registered address; this
        simulation shows it here.
      </p>
      <p>
        <Link to={`/enroll?county=${encodeURIComponent(countyId)}`}>Create your passkey</Link> with
        it before it expires. It works once.
      </p>
    </Alert>
  );
}
