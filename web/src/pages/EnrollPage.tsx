import { useId, useState, type FormEvent } from 'react';
import { findTier, parseEnrollmentCode, type PasskeyRegisterVerifyResponse } from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  Alert,
  CountySelect,
  ErrorAlert,
  NotDeployedNotice,
  PageTitle,
  useCounty,
  useTierDeployed,
} from '../components.js';
import { Link, useQueryParam } from '../router.js';
import { formatEnrollmentCodeInput } from '../lib/codes.js';
import { describeError } from '../lib/messages.js';
import { createPasskey, passkeysSupported } from '../lib/webauthn.js';

export function EnrollPage() {
  const { cfg, api } = useApp();
  const id = useId();
  const [countyId, setCountyId] = useCounty();
  // Where the code came from: a county registrar (default) or the federal election office.
  const [tierParam, setTierParam] = useQueryParam('tier');
  const federal = tierParam === cfg.federal.id;
  const tierId = federal ? cfg.federal.id : countyId;
  const deployed = useTierDeployed(tierId);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{
    tierId: string;
    result: PasskeyRegisterVerifyResponse;
  } | null>(null);

  const enroll = async () => {
    setError(null);
    const canonical = parseEnrollmentCode(code);
    if (canonical === null) {
      setError('Enter the 12-character code exactly as the registrar gave it (XXXX-XXXX-XXXX).');
      return;
    }
    try {
      const { challengeId, options } = await api.passkeyRegisterOptions(tierId, {
        enrollmentCode: formatEnrollmentCodeInput(canonical),
      });
      const response = await createPasskey(options);
      const result = await api.passkeyRegisterVerify(tierId, challengeId, response);
      setCode(''); // single use: never kept
      setDone({ tierId, result });
    } catch (err) {
      setError(describeError(err));
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    void enroll().finally(() => setBusy(false));
  };

  if (done !== null) {
    const { result } = done;
    const tierName = findTier(cfg, done.tierId)?.name ?? done.tierId;
    const next =
      result.role === 'admin'
        ? '/admin'
        : `${result.role === 'registrar' ? '/registrar' : '/login'}?county=${done.tierId}`;
    const nextLabel =
      result.role === 'admin'
        ? 'Go to the election admin page'
        : result.role === 'registrar'
          ? 'Go to the registrar page'
          : 'Sign in with your passkey';
    return (
      <>
        <PageTitle>Passkey created</PageTitle>
        <Alert tone="success" title="Passkey created">
          <p>
            Passkey created for your {result.role} account at {tierName}. It is recorded on{' '}
            {tierName}'s public board as entry #{result.boardSeq}.
          </p>
          <p className="hint">
            The board entry says only that a {result.role} passkey was enrolled; it contains no
            personal details.
          </p>
        </Alert>
        <p>
          <Link className="button" to={next}>
            {nextLabel}
          </Link>
        </p>
      </>
    );
  }

  return (
    <>
      <PageTitle>Create your passkey</PageTitle>
      <p className="lead">
        Enter the one-time enrollment code your county registrar (or, for election admins, the
        federal election office) gave you. Your device will then create a passkey for this site,
        protected by your PIN, fingerprint or face. Codes work once and expire 15 minutes after they
        are issued.
      </p>
      <fieldset className="choice">
        <legend>Where did you get the code?</legend>
        <div className="radio">
          <input
            id={`${id}-county`}
            type="radio"
            name={`${id}-where`}
            checked={!federal}
            onChange={() => setTierParam('county')}
          />
          <label htmlFor={`${id}-county`}>My county registrar</label>
        </div>
        <div className="radio">
          <input
            id={`${id}-federal`}
            type="radio"
            name={`${id}-where`}
            checked={federal}
            onChange={() => setTierParam(cfg.federal.id)}
          />
          <label htmlFor={`${id}-federal`}>Federal election office</label>
        </div>
      </fieldset>
      {!federal && <CountySelect value={countyId} onChange={setCountyId} />}
      {!deployed ? (
        <NotDeployedNotice />
      ) : !passkeysSupported() ? (
        <Alert tone="warning" title="Passkeys are not available">
          <p>
            This browser does not support passkeys. Try a current version of Chrome, Edge, Firefox
            or Safari.
          </p>
        </Alert>
      ) : (
        <form className="panel" onSubmit={onSubmit} noValidate>
          <div className="field">
            <label htmlFor={`${id}-code`}>Enrollment code</label>
            <input
              id={`${id}-code`}
              className="code-input"
              value={code}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX-XXXX"
              aria-describedby={`${id}-code-hint`}
              onChange={(e) => setCode(formatEnrollmentCodeInput(e.target.value))}
            />
            <p className="hint" id={`${id}-code-hint`}>
              Upper or lower case; spaces and hyphens are ignored.
            </p>
          </div>
          <div aria-live="polite">
            <ErrorAlert message={error} />
          </div>
          <div className="actions">
            <button type="submit" disabled={busy} aria-busy={busy}>
              {busy ? 'Waiting for your device…' : 'Create passkey'}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
