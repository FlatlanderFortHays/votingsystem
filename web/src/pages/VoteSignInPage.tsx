// Vote -> Already registered (site restructure A5): passkey sign-in (no username), then the voter's
// page. It lists the elections that are open, each verified in this browser against the federal key
// pinned in the site's build (lib/voter.ts), each with a "Vote in this election" link to its ballot
// page (Phase 4b). The registration and passkeys stay available, collapsed. Arriving
// from Register to vote with `?notice=already-registered` repeats "It looks like you are already
// registered" (that one fact, nothing about any application).
import { useCallback, useEffect, useId, useState } from 'react';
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
import { Link, useLocation } from '../router.js';
import {
  describeError,
  isSessionEnded,
  reasonText,
  STATUS_EXPLANATIONS,
  STATUS_LABELS,
} from '../lib/messages.js';
import { fixedDelay } from '../lib/polling.js';
import { ALREADY_REGISTERED_TEXT } from '../lib/register-flow.js';
import {
  ballotPath,
  checkVotePath,
  electionStatusPath,
  hasAlreadyRegisteredNotice,
  PAGE_PATHS,
  registrarPath,
  voterEnrollPath,
} from '../lib/routes.js';
import { countyName } from '../lib/tiers.js';
import {
  countyLine,
  loadOpenElections,
  OPEN_ELECTIONS_POLL_MS,
  VOTE_BUTTON_LABEL,
  VOTE_NOTE,
  type OpenElectionsResult,
} from '../lib/voter.js';
import { createPasskey, passkeysSupported } from '../lib/webauthn.js';
import { usePolling } from '../use-polling.js';
import { useSession, type ActiveSession } from '../use-session.js';

export function VoteSignInPage() {
  const { cfg } = useApp();
  const { search } = useLocation();
  const [countyId, setCountyId] = useCounty();
  const deployed = useTierDeployed(countyId);
  const { session, checking, ended, signIn, signOut, expire } = useSession(countyId, 'voter');
  const [error, setError] = useState<string | null>(null);
  const [registrarNotice, setRegistrarNotice] = useState(false);
  const county = countyName(cfg, countyId);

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
      <PageTitle>{session !== null ? 'Your elections' : 'Sign in to vote'}</PageTitle>
      <CountySelect value={countyId} onChange={setCountyId} disabled={session !== null} />
      {!deployed ? (
        <NotDeployedNotice />
      ) : session !== null ? (
        <VoterHome
          countyId={countyId}
          session={session}
          onSignOut={signOut}
          onSessionEnded={expire}
        />
      ) : checking ? (
        <p role="status">Checking your session…</p>
      ) : (
        <>
          {hasAlreadyRegisteredNotice(search) && (
            <Alert tone="info" title={ALREADY_REGISTERED_TEXT.title}>
              <p>{ALREADY_REGISTERED_TEXT.paragraphs[0]}</p>
              <p className="hint">
                {ALREADY_REGISTERED_TEXT.paragraphs[1]} Register again:{' '}
                <Link to={PAGE_PATHS['vote-register']}>register with another sample</Link>.
              </p>
            </Alert>
          )}
          {!passkeysSupported() ? (
            <Alert tone="warning" title="Passkeys are not available">
              <p>This browser does not support passkeys.</p>
            </Alert>
          ) : (
            <section className="panel">
              <p>
                Sign in to {county} with your passkey. You don't need a username: your device shows
                the passkeys it has for this site.
              </p>
              {ended && (
                <Alert tone="info">
                  <p>Your session ended. Please sign in again.</p>
                </Alert>
              )}
              {registrarNotice && (
                <Alert tone="info" title="This is a registrar passkey">
                  <p>
                    You signed in as a registrar of {county}.{' '}
                    <Link to={registrarPath(countyId)}>Open the County registrar page</Link>.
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
            </section>
          )}
          <p>
            Not registered yet? <Link to={PAGE_PATHS['vote-register']}>Register to vote</Link>. Have
            a code from a registrar?{' '}
            <Link to={voterEnrollPath(countyId)}>Create your passkey with it</Link>.
          </p>
          <details className="panel">
            <summary>Lost your passkey?</summary>
            <p>
              Your county registrar re-checks your identity and gives you a recovery code. Every
              passkey you had stops working, and you create a new one with the code.
            </p>
            <p>
              In this demo you can play the registrar yourself: Manage Election, Dev options, Become
              a registrar for {county}; then in County registrar find your application and choose
              Recovery.
            </p>
            <p>
              <Link to={PAGE_PATHS['manage-dev']}>Open Dev options</Link> ·{' '}
              <Link to={voterEnrollPath(countyId)}>Enter a recovery code</Link>
            </p>
          </details>
        </>
      )}
    </>
  );
}

/** The signed-in voter's page: Sign out, the open elections, then registration and passkeys. */
function VoterHome({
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
      <div className="actions">
        <AsyncButton className="button-secondary" onClick={onSignOut} busyLabel="Signing out…">
          Sign out
        </AsyncButton>
      </div>
      {registration !== null && registration.status !== 'registered' && (
        <Alert tone="warning" title="You can't vote yet">
          <p>
            {STATUS_LABELS[registration.status]}: {STATUS_EXPLANATIONS[registration.status]}
          </p>
        </Alert>
      )}

      <OpenElections countyId={session.view.countyId} />

      <details className="panel">
        <summary>Your registration and passkeys</summary>
        <section aria-labelledby="reg-title">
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

        <section aria-labelledby="keys-title">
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
          </div>
        </section>
      </details>
    </>
  );
}

/** The open elections, verified in this browser every 15 s while the page is visible. */
function OpenElections({ countyId }: { countyId: string }) {
  const { api, cfg } = useApp();
  const baseId = useId();
  const [result, setResult] = useState<OpenElectionsResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  usePolling(
    async (isCurrent) => {
      try {
        const next = await loadOpenElections(api, cfg, countyId);
        if (isCurrent()) {
          setResult(next);
          setError(null);
        }
        return { ok: true, running: false };
      } catch (err) {
        // Keep the last result on screen; say why it is not fresh.
        if (isCurrent()) setError(describeError(err));
        return { ok: false, running: false };
      }
    },
    fixedDelay(OPEN_ELECTIONS_POLL_MS),
    countyId,
  );

  const n = result?.unverified.length ?? 0;
  return (
    <section className="panel" aria-labelledby={`${baseId}-title`}>
      <h2 id={`${baseId}-title`}>Open elections</h2>
      <p className="hint">Checked in your browser every 15 seconds while this page is open.</p>
      <div aria-live="polite">
        <ErrorAlert message={error} />
      </div>
      {result === null ? (
        error === null && <p role="status">Looking for open elections…</p>
      ) : (
        <>
          {result.open.length === 0 ? (
            <p>
              No election is open right now. An election official opens one under{' '}
              <Link to={PAGE_PATHS.manage}>Manage Election</Link>; Randomize election in{' '}
              <Link to={PAGE_PATHS['manage-dev']}>Dev options</Link> creates and opens one in about
              a minute.
            </p>
          ) : (
            <ul className="plain-list election-list">
              {result.open.map((e, i) => {
                const noteId = `${baseId}-note-${i}`;
                return (
                  <li key={e.electionId} className="election-card">
                    <h3>{e.title}</h3>
                    <p className="mono">{e.electionId}</p>
                    <p>
                      Voting window: {formatTime(e.opensAt)} to {formatTime(e.closesAt)}
                    </p>
                    <p>
                      <span className="badge badge-ok">Verified in your browser</span>{' '}
                      <span className="hint">
                        Federal's signatures on the manifest and on all {e.recordCount} lifecycle
                        records were checked against the federal key built into this site.
                      </span>
                    </p>
                    <p>{countyLine(e)}</p>
                    <div className="actions">
                      <Link
                        to={ballotPath(countyId, e.electionId)}
                        className="button"
                        aria-describedby={noteId}
                      >
                        {VOTE_BUTTON_LABEL}
                      </Link>
                      <Link to={electionStatusPath(e.electionId)}>Election status</Link>
                      <Link to={checkVotePath(countyId)}>Check my vote</Link>
                    </div>
                    <p id={noteId} className="hint">
                      {VOTE_NOTE}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
          {n > 0 && (
            <>
              <p>
                {n === 1
                  ? '1 election that federal lists as open could not be verified in your browser, so it is not shown:'
                  : `${n} elections that federal lists as open could not be verified in your browser, so they are not shown:`}
              </p>
              <ul>
                {result.unverified.map((u) => (
                  <li key={u.electionId}>
                    <span className="mono">{u.electionId}</span>: {u.reason}{' '}
                    <Link to={electionStatusPath(u.electionId)}>Election status</Link>
                  </li>
                ))}
              </ul>
            </>
          )}
          {result.skipped > 0 && (
            <p className="hint">
              {result.skipped} more elections listed as open were not checked (only the newest 10
              are).
            </p>
          )}
        </>
      )}
    </section>
  );
}
