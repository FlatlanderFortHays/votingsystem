import { useCallback, useEffect, useState } from 'react';
import type { PasskeyView, VoterRegistrationView } from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  Alert,
  AsyncButton,
  CountySelect,
  ErrorAlert,
  NotDeployedNotice,
  PageTitle,
  formatTime,
  useCounty,
  useTierDeployed,
} from '../components.js';
import { Link } from '../router.js';
import {
  describeError,
  isSessionEnded,
  reasonText,
  STATUS_EXPLANATIONS,
  STATUS_LABELS,
} from '../lib/messages.js';
import { countyName } from '../lib/tiers.js';
import { createPasskey, passkeysSupported } from '../lib/webauthn.js';
import { useSession, type ActiveSession } from '../use-session.js';

export function LoginPage() {
  const { cfg } = useApp();
  const [countyId, setCountyId] = useCounty();
  const deployed = useTierDeployed(countyId);
  const { session, checking, ended, signIn, signOut, expire } = useSession(countyId, 'voter');
  const [error, setError] = useState<string | null>(null);
  const [registrarNotice, setRegistrarNotice] = useState(false);

  useEffect(() => {
    setError(null);
    setRegistrarNotice(false);
  }, [countyId]);

  const doSignIn = async () => {
    setError(null);
    setRegistrarNotice(false);
    try {
      const result = await signIn();
      if (result.session.role === 'registrar') setRegistrarNotice(true);
    } catch (err) {
      setError(describeError(err));
    }
  };

  return (
    <>
      <PageTitle>Voter sign-in</PageTitle>
      <CountySelect value={countyId} onChange={setCountyId} disabled={session !== null} />
      {!deployed ? (
        <NotDeployedNotice />
      ) : session !== null ? (
        <VoterDashboard
          countyId={countyId}
          session={session}
          onSignOut={signOut}
          onSessionEnded={expire}
        />
      ) : checking ? (
        <p role="status">Checking your session…</p>
      ) : !passkeysSupported() ? (
        <Alert tone="warning" title="Passkeys are not available">
          <p>This browser does not support passkeys.</p>
        </Alert>
      ) : (
        <section className="panel">
          <p>
            Sign in to {countyName(cfg, countyId)} with your passkey. You do not need a username:
            your device shows the passkeys it has for this site.
          </p>
          {ended && (
            <Alert tone="info">
              <p>Your session ended. Please sign in again.</p>
            </Alert>
          )}
          {registrarNotice && (
            <Alert tone="info" title="This is a registrar passkey">
              <p>
                You signed in as a registrar of {countyName(cfg, countyId)}.{' '}
                <Link to={`/registrar?county=${countyId}`}>Open the registrar page</Link>.
              </p>
            </Alert>
          )}
          <div aria-live="polite">
            <ErrorAlert message={error} />
          </div>
          <div className="actions">
            <AsyncButton onClick={doSignIn} busyLabel="Waiting for your device…">
              Sign in with a passkey
            </AsyncButton>
          </div>
          <p className="hint">
            No passkey yet?{' '}
            <Link to={`/enroll?county=${countyId}`}>Create one with your enrollment code</Link>.
          </p>
        </section>
      )}
    </>
  );
}

function VoterDashboard({
  countyId,
  session,
  onSignOut,
  onSessionEnded,
}: {
  countyId: string;
  session: ActiveSession;
  onSignOut: () => Promise<void>;
  onSessionEnded: () => void;
}) {
  const { api } = useApp();
  const [registration, setRegistration] = useState<VoterRegistrationView | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handle = useCallback(
    (err: unknown) => {
      if (isSessionEnded(err)) onSessionEnded();
      else setError(describeError(err));
    },
    [onSessionEnded],
  );

  const load = useCallback(async () => {
    setError(null);
    try {
      const [reg, keys] = await Promise.all([
        api.voterRegistration(countyId, session.token),
        api.listPasskeys(countyId, session.token),
      ]);
      setRegistration(reg);
      setPasskeys(keys.passkeys);
    } catch (err) {
      handle(err);
    }
  }, [api, countyId, session.token, handle]);

  useEffect(() => {
    void load();
  }, [load]);

  const addPasskey = async () => {
    setError(null);
    setNotice(null);
    try {
      const { challengeId, options } = await api.passkeyRegisterOptions(countyId, {
        token: session.token,
      });
      const response = await createPasskey(options);
      const result = await api.passkeyRegisterVerify(
        countyId,
        challengeId,
        response,
        session.token,
      );
      setNotice(
        `Passkey added. It is recorded on the county's public board as entry #${result.boardSeq}.`,
      );
      await load();
    } catch (err) {
      handle(err);
    }
  };

  const reason = registration === null ? null : reasonText(registration.reason);

  return (
    <>
      <section className="panel" aria-labelledby="reg-title">
        <h2 id="reg-title">Your registration</h2>
        {registration === null ? (
          error === null && <p role="status">Loading…</p>
        ) : (
          <dl className="details">
            <dt>Status</dt>
            <dd>
              <strong>{STATUS_LABELS[registration.status]}</strong>
              <br />
              <span className="hint">{STATUS_EXPLANATIONS[registration.status]}</span>
            </dd>
            {reason !== null && (
              <>
                <dt>Reason</dt>
                <dd>{reason}</dd>
              </>
            )}
            <dt>Statewide voter id</dt>
            <dd className="mono">{registration.statewideId ?? 'not assigned yet'}</dd>
            <dt>Session</dt>
            <dd>
              Signed in as <span className="mono">{session.view.label}</span>; ends at the latest{' '}
              {formatTime(session.view.expiresAt)}.
            </dd>
          </dl>
        )}
      </section>

      <section className="panel" aria-labelledby="keys-title">
        <h2 id="keys-title">Your passkeys</h2>
        {passkeys === null ? null : passkeys.length === 0 ? (
          <p>No active passkeys.</p>
        ) : (
          <ul className="plain-list">
            {passkeys.map((p) => (
              <li key={p.credentialId} className="passkey">
                <span className="mono" title={p.credentialId}>
                  …{p.credentialId.slice(-10)}
                </span>
                <span className="hint">
                  created {formatTime(p.createdAt)}
                  {p.lastUsedAt !== null && <> · last used {formatTime(p.lastUsedAt)}</>}
                  {p.backedUp && <> · synced</>}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div aria-live="polite">
          {notice !== null && (
            <Alert tone="success">
              <p>{notice}</p>
            </Alert>
          )}
          <ErrorAlert message={error} />
        </div>
        <div className="actions">
          <AsyncButton
            className="button-secondary"
            onClick={addPasskey}
            busyLabel="Waiting for your device…"
          >
            Add another passkey
          </AsyncButton>
          <AsyncButton className="button-secondary" onClick={onSignOut} busyLabel="Signing out…">
            Sign out
          </AsyncButton>
        </div>
      </section>
    </>
  );
}
