import { useId, useState, type FormEvent } from 'react';
import { parseEnrollmentCode, type PasskeyRegisterVerifyResponse } from '@vs/shared';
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
import { Link } from '../router.js';
import { formatEnrollmentCodeInput } from '../lib/codes.js';
import { describeError } from '../lib/messages.js';
import { countyName } from '../lib/tiers.js';
import { createPasskey, passkeysSupported } from '../lib/webauthn.js';

export function EnrollPage() {
  const { cfg, api } = useApp();
  const id = useId();
  const [countyId, setCountyId] = useCounty();
  const deployed = useTierDeployed(countyId);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{
    countyId: string;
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
      const { challengeId, options } = await api.passkeyRegisterOptions(countyId, {
        enrollmentCode: formatEnrollmentCodeInput(canonical),
      });
      const response = await createPasskey(options);
      const result = await api.passkeyRegisterVerify(countyId, challengeId, response);
      setCode(''); // single use: never kept
      setDone({ countyId, result });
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
    const next = result.role === 'registrar' ? '/registrar' : '/login';
    return (
      <>
        <PageTitle>Passkey created</PageTitle>
        <Alert tone="success" title="Passkey created">
          <p>
            Passkey created for your {result.role} account at {countyName(cfg, done.countyId)}. It
            is recorded on the county's public board as entry #{result.boardSeq}.
          </p>
          <p className="hint">
            The board entry says only that a {result.role} passkey was enrolled; it contains no
            personal details.
          </p>
        </Alert>
        <p>
          <Link className="button" to={`${next}?county=${done.countyId}`}>
            {result.role === 'registrar' ? 'Go to the registrar page' : 'Sign in with your passkey'}
          </Link>
        </p>
      </>
    );
  }

  return (
    <>
      <PageTitle>Create your passkey</PageTitle>
      <p className="lead">
        Enter the one-time enrollment code your county registrar gave you. Your device will then
        create a passkey for this site, protected by your PIN, fingerprint or face. Codes work once
        and expire 15 minutes after they are issued.
      </p>
      <CountySelect value={countyId} onChange={setCountyId} />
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
