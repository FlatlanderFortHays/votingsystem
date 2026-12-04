// Federal election admin (Phase 3): passkey sign-in at the federal tier, then the lifecycle
// DRAFT -> KEY_CEREMONY (trustee keys, manifest) -> OPEN -> CLOSED. Every federal answer is
// verified in this browser against the pinned federal key before its manifest hash is shown.
// Phase 5b: CLOSED -> TALLYING (Start the count), the trustees' decryption shares (each
// .shares.json checked in this browser before it is sent; federal checks every proof again), and
// TALLYING -> CERTIFIED (Certify).
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ElectionIdSchema,
  optionalOptionRefs,
  type CountView,
  type CreateElectionRequestInput,
  type ElectionDetail,
  type ElectionList,
  type FinalizeManifestRequest,
  type TrusteePublicKeyWire,
  type TrusteeSharesFile,
} from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  Alert,
  AsyncButton,
  ConfirmDialog,
  CopyButton,
  ElectionSelect,
  ErrorAlert,
  HashText,
  NotDeployedNotice,
  PageTitle,
  VerificationSummary,
  formatTime,
  useTierDeployed,
} from '../components.js';
import { Link, useQueryParam } from '../router.js';
import { basisCountyText, parseSharesFile, verifyCount } from '../lib/count.js';
import { fixedDelay } from '../lib/polling.js';
import { usePolling } from '../use-polling.js';
import {
  includedOptionsText,
  isoToLocalInput,
  localInputToIso,
  optionalOptionChoices,
  parseTrusteeKeyFile,
  shortHash,
  STATE_LABELS,
  suggestElectionId,
  trusteeName,
  verifyFederalDetail,
} from '../lib/election.js';
import { describeError, isSessionEnded } from '../lib/messages.js';
import { electionStatusPath, federalEnrollPath, PAGE_PATHS } from '../lib/routes.js';
import { passkeysSupported } from '../lib/webauthn.js';
import { useSession, type ActiveSession } from '../use-session.js';
import { RecordTable } from './ElectionPage.js';

/** A trustee .pub.json is about 200 bytes; anything far larger is not one. */
const MAX_KEY_FILE_BYTES = 16 * 1024;
/** A trustee's .shares.json: at most 512 shares of about 400 bytes. */
const MAX_SHARES_FILE_BYTES = 1024 * 1024;
const COUNT_POLL_MS = 10_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function AdminPage() {
  const { cfg } = useApp();
  const federalId = cfg.federal.id;
  const deployed = useTierDeployed(federalId);
  const { session, checking, ended, signIn, signOut, expire } = useSession(federalId, 'admin');
  const [error, setError] = useState<string | null>(null);
  const [wrongRole, setWrongRole] = useState(false);

  const doSignIn = async () => {
    setError(null);
    setWrongRole(false);
    try {
      const result = await signIn();
      if (result.session.role !== 'admin') setWrongRole(true);
    } catch (err) {
      setError(describeError(err));
    }
  };

  return (
    <>
      <PageTitle>Election admin</PageTitle>
      {!deployed ? (
        <NotDeployedNotice />
      ) : session !== null ? (
        <AdminConsole session={session} onSignOut={signOut} onSessionEnded={expire} />
      ) : checking ? (
        <p role="status">Checking your session…</p>
      ) : !passkeysSupported() ? (
        <Alert tone="warning" title="Passkeys are not available">
          <p>This browser does not support passkeys.</p>
        </Alert>
      ) : (
        <section className="panel">
          <p>
            Sign in with your election admin passkey for the federal election office. The first
            admin gets a one-time code from <code>npm run admin:bootstrap -- --tier federal</code>{' '}
            or from Become election admin under{' '}
            <Link to={PAGE_PATHS['manage-dev']}>Staff roles</Link>, and creates a passkey on the{' '}
            <Link to={federalEnrollPath(federalId)}>staff enroll page</Link> (choose “Federal
            election office”).
          </p>
          {ended && (
            <Alert tone="info">
              <p>Your session ended. Please sign in again.</p>
            </Alert>
          )}
          {wrongRole && (
            <Alert tone="warning" title="Not an election admin passkey">
              <p>That passkey does not belong to an election admin account.</p>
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
    </>
  );
}

function AdminConsole({
  session,
  onSignOut,
  onSessionEnded,
}: {
  session: ActiveSession;
  onSignOut: () => Promise<void>;
  onSessionEnded: () => void;
}) {
  const { api } = useApp();
  const [param, setParam] = useQueryParam('election');
  const [list, setList] = useState<ElectionList | null>(null);
  const [detail, setDetail] = useState<ElectionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const token = session.token;

  const selected = param ?? list?.elections[0]?.electionId ?? null;

  const handle = useCallback(
    (err: unknown) => {
      if (isSessionEnded(err)) onSessionEnded();
      else setError(describeError(err));
    },
    [onSessionEnded],
  );

  const refresh = useCallback(async () => {
    try {
      const nextList = await api.listElections();
      setList(nextList);
      const electionId = param ?? nextList.elections[0]?.electionId ?? null;
      setDetail(electionId === null ? null : await api.electionDetail(electionId));
    } catch (err) {
      handle(err);
    }
  }, [api, param, handle]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Runs one admin action; on success shows its answer and a short notice. */
  const act = async (done: string, run: () => Promise<ElectionDetail>) => {
    setError(null);
    setNotice(null);
    try {
      const next = await run();
      setDetail(next);
      setNotice(done);
      if (next.electionId !== selected) setParam(next.electionId);
      window.requestAnimationFrame(() => noticeRef.current?.focus());
    } catch (err) {
      handle(err);
    }
    try {
      setList(await api.listElections());
    } catch {
      // the list refreshes on the next action or reload
    }
  };

  return (
    <>
      <div className="toolbar">
        <p>
          Signed in as election admin <span className="mono">{session.view.label}</span>
        </p>
        <div className="actions">
          <AsyncButton className="button-secondary" onClick={refresh} busyLabel="Refreshing…">
            Refresh
          </AsyncButton>
          <AsyncButton className="button-secondary" onClick={onSignOut} busyLabel="Signing out…">
            Sign out
          </AsyncButton>
        </div>
      </div>

      <div aria-live="polite">
        <ErrorAlert message={error} />
      </div>
      {notice !== null && (
        <div ref={noticeRef} tabIndex={-1} className="result-focus">
          <Alert tone="success">
            <p>{notice}</p>
          </Alert>
        </div>
      )}

      <CreateElection
        onCreate={(request) =>
          act(`Election ${request.electionId} created (Draft).`, () =>
            api.createElection(token, request),
          )
        }
      />

      {list !== null && list.elections.length > 0 && selected !== null && (
        <ElectionSelect
          elections={list.elections}
          value={selected}
          onChange={(id) => {
            setNotice(null);
            setError(null);
            setParam(id);
          }}
        />
      )}

      {detail !== null && detail.electionId === selected && (
        <ElectionConsole
          detail={detail}
          onStartCeremony={() =>
            act('The key ceremony has started. Trustees can now generate their keys.', () =>
              api.startCeremony(token, detail.electionId),
            )
          }
          onUpload={(key) =>
            act(`Public key for trustee ${key.trusteeId} uploaded.`, () =>
              api.uploadTrusteeKey(token, detail.electionId, key),
            )
          }
          onFinalize={(votingWindow) =>
            act('The manifest is finalized and signed by federal.', () =>
              api.finalizeManifest(token, detail.electionId, votingWindow),
            )
          }
          onOpen={() =>
            act('The election is open.', () => api.openElection(token, detail.electionId))
          }
          onClose={() =>
            act('The election is closed.', () => api.closeElection(token, detail.electionId))
          }
          onStartCount={() =>
            act(
              "The count has started: federal looked at every county's three databases, signed " +
                'the count basis and moved the election to Tallying.',
              async () => {
                await api.startCount(token, detail.electionId);
                return api.electionDetail(detail.electionId);
              },
            )
          }
          onUploadShares={(file) =>
            act(
              `The decryption shares of trustee ${file.trusteeId} were uploaded; federal checked ` +
                'every proof.',
              async () => {
                await api.uploadShares(token, detail.electionId, file);
                return api.electionDetail(detail.electionId);
              },
            )
          }
          onCertify={() =>
            act('The election is certified (record 6).', () =>
              api.certify(token, detail.electionId),
            )
          }
          onError={(message) => {
            setNotice(null);
            setError(message);
          }}
        />
      )}
    </>
  );
}

function CreateElection({
  onCreate,
}: {
  onCreate: (request: CreateElectionRequestInput) => Promise<void>;
}) {
  const { cfg } = useApp();
  const id = useId();
  const choices = optionalOptionChoices(cfg.ballotTemplate.contests);
  const [electionId, setElectionId] = useState(() => suggestElectionId(new Date()));
  const [included, setIncluded] = useState<ReadonlySet<string>>(() => new Set());
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const toggle = (key: string, on: boolean) => {
    setIncluded((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const value = electionId.trim();
    if (!ElectionIdSchema.safeParse(value).success) {
      setFieldError(
        'Use 1 to 64 lower-case letters, digits and hyphens, starting with a letter or digit.',
      );
      return;
    }
    setFieldError(null);
    setBusy(true);
    // Template order, whatever order the boxes were ticked in.
    const includeOptional = optionalOptionRefs(cfg.ballotTemplate.contests).filter((r) =>
      included.has(`${r.contestId}/${r.optionId}`),
    );
    void onCreate({ electionId: value, includeOptional })
      .then(() => setElectionId(suggestElectionId(new Date())))
      .finally(() => setBusy(false));
  };

  return (
    <form className="panel" onSubmit={onSubmit} noValidate aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Create an election</h2>
      <p className="hint">
        The title, contests and ballot styles come from the site's config (“
        {cfg.ballotTemplate.title}”). Election ids are never reused.
      </p>
      <div className="field">
        <label htmlFor={`${id}-id`}>Election id</label>
        <input
          id={`${id}-id`}
          className="mono"
          value={electionId}
          spellCheck={false}
          autoCapitalize="none"
          aria-invalid={fieldError !== null}
          aria-describedby={fieldError !== null ? `${id}-err` : undefined}
          onChange={(e) => setElectionId(e.target.value)}
        />
      </div>
      {fieldError !== null && (
        <p className="field-error" id={`${id}-err`}>
          {fieldError}
        </p>
      )}
      {choices.length > 0 && (
        <fieldset className="choice">
          <legend>Optional ballot options</legend>
          {choices.map((c) => (
            <div className="checkbox" key={c.key}>
              <input
                id={`${id}-opt-${c.key}`}
                type="checkbox"
                checked={included.has(c.key)}
                onChange={(e) => toggle(c.key, e.target.checked)}
              />
              <label htmlFor={`${id}-opt-${c.key}`}>{c.label}</label>
            </div>
          ))}
          <p className="hint">
            A ticked option is on this election's ballot; an unticked one is left off.
          </p>
        </fieldset>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} aria-busy={busy}>
          {busy ? 'Creating…' : 'Create election'}
        </button>
      </div>
    </form>
  );
}

function ElectionConsole({
  detail,
  onStartCeremony,
  onUpload,
  onFinalize,
  onOpen,
  onClose,
  onStartCount,
  onUploadShares,
  onCertify,
  onError,
}: {
  detail: ElectionDetail;
  onStartCeremony: () => Promise<void>;
  onUpload: (key: TrusteePublicKeyWire) => Promise<void>;
  onFinalize: (votingWindow: FinalizeManifestRequest) => Promise<void>;
  onOpen: () => Promise<void>;
  onClose: () => Promise<void>;
  onStartCount: () => Promise<void>;
  onUploadShares: (file: TrusteeSharesFile) => Promise<void>;
  onCertify: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const { cfg } = useApp();
  const [confirmClose, setConfirmClose] = useState(false);
  const [confirmCount, setConfirmCount] = useState(false);
  const verification = useMemo(() => verifyFederalDetail(cfg, detail), [cfg, detail]);
  const allUploaded = detail.trustees.every((t) => t.key !== null);
  const state = detail.state;

  return (
    <section className="panel" aria-labelledby="election-console-title">
      <h2 id="election-console-title">
        {detail.title} <span className={`badge badge-state-${state}`}>{STATE_LABELS[state]}</span>
      </h2>
      <dl className="details">
        <dt>Election id</dt>
        <dd className="mono">{detail.electionId}</dd>
        <dt>Created</dt>
        <dd>{formatTime(detail.createdAt)}</dd>
        <dt>Updated</dt>
        <dd>{formatTime(detail.updatedAt)}</dd>
        <dt>Optional options</dt>
        <dd>{includedOptionsText(cfg.ballotTemplate.contests, detail.includeOptional)}</dd>
        <dt>Public status</dt>
        <dd>
          <Link to={electionStatusPath(detail.electionId)}>See every tier for this election</Link>
        </dd>
      </dl>

      {state === 'DRAFT' && (
        <>
          <h3>Next step: the key ceremony</h3>
          <p>
            Starting the key ceremony lets each of the {detail.trustees.length} trustees generate a
            key pair for this election. The election's decryption key never exists in one place: all
            trustees are needed to decrypt the totals.
          </p>
          <div className="actions">
            <AsyncButton onClick={onStartCeremony} busyLabel="Starting…">
              Start key ceremony
            </AsyncButton>
          </div>
        </>
      )}

      {state === 'KEY_CEREMONY' && (
        <>
          <h3>Trustee keys</h3>
          <TrusteeSlots detail={detail} />
          {detail.manifest === null && (
            <TrusteeUpload
              electionId={detail.electionId}
              disabled={allUploaded}
              onUpload={onUpload}
              onError={onError}
            />
          )}
          {detail.manifest === null ? (
            <FinalizeForm enabled={allUploaded} onFinalize={onFinalize} onError={onError} />
          ) : (
            <>
              <h3>Open the election</h3>
              <p>
                The manifest is published. Check on the{' '}
                <Link to={electionStatusPath(detail.electionId)}>election status page</Link> that
                every tier holds the same manifest hash, then open the election.
              </p>
              <div className="actions">
                <AsyncButton onClick={onOpen} busyLabel="Opening…">
                  Open election
                </AsyncButton>
              </div>
            </>
          )}
        </>
      )}

      {state === 'OPEN' && (
        <>
          <h3>Voting is open</h3>
          <p>Close the election when the voting window ends. Closing cannot be undone.</p>
          <div className="actions">
            <button type="button" className="button-danger" onClick={() => setConfirmClose(true)}>
              Close election…
            </button>
          </div>
        </>
      )}

      {state === 'CLOSED' && (
        <>
          <h3>Next step: the count</h3>
          <p>
            The tiers no longer accept ballots. Starting the count makes federal take a fresh look
            at every county's three databases (the county's, its state's and its own), sign the
            count basis and move the election to Tallying at every tier.
          </p>
          <p className="hint">
            Wait until the{' '}
            <Link to={electionStatusPath(detail.electionId)}>election status page</Link> shows every
            tier Closed: a tier that has not closed yet counts as not answering.
          </p>
          <div className="actions">
            <button type="button" className="button-danger" onClick={() => setConfirmCount(true)}>
              Start the count…
            </button>
          </div>
        </>
      )}

      {state === 'TALLYING' && (
        <CountAdmin
          detail={detail}
          verification={verification}
          onUploadShares={onUploadShares}
          onCertify={onCertify}
          onError={onError}
        />
      )}

      {state === 'CERTIFIED' && (
        <Alert tone="info" title="Certified">
          <p>
            Every database that agrees with the count basis published exactly federal's numbers;
            federal signed record 6. The results are on the election's page.
          </p>
        </Alert>
      )}

      <h3>Verified in this browser</h3>
      <VerificationSummary verification={verification} recordCount={detail.records.length} />
      <RecordTable detail={detail} verification={verification} />

      <ConfirmDialog
        open={confirmCount}
        title="Start the count?"
        confirmLabel="Start the count"
        onCancel={() => setConfirmCount(false)}
        onConfirm={() => {
          setConfirmCount(false);
          void onStartCount();
        }}
      >
        <p>
          Federal takes a fresh look at every county's three databases, signs the count basis and
          moves the election to Tallying at every tier. This cannot be undone.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirmClose}
        title="Close the election?"
        confirmLabel="Close election"
        onCancel={() => setConfirmClose(false)}
        onConfirm={() => {
          setConfirmClose(false);
          void onClose();
        }}
      >
        <p>
          <strong>Closing is final: the tiers stop accepting ballots.</strong> Election{' '}
          <span className="mono">{detail.electionId}</span> moves from Open to Closed at every tier.
        </p>
      </ConfirmDialog>
    </section>
  );
}

function TrusteeSlots({ detail }: { detail: ElectionDetail }) {
  const { cfg } = useApp();
  return (
    <ul className="plain-list">
      {detail.trustees.map((slot) => {
        const command = `npm run trustee:keygen -- --election ${detail.electionId} --trustee ${slot.trusteeId}`;
        return (
          <li key={slot.trusteeId} className="trustee-slot">
            <div className="recent-head">
              <strong>
                {trusteeName(cfg, slot.trusteeId)}{' '}
                <span className="hint mono">({slot.trusteeId})</span>
              </strong>
              {slot.key !== null ? (
                <span className="badge badge-ok">Uploaded</span>
              ) : (
                <span className="badge badge-waiting">Waiting</span>
              )}
            </div>
            {slot.key !== null ? (
              <p className="hint">
                Key <HashText hash={slot.key.publicKey} short={shortHash(slot.key.publicKey)} />
                {slot.uploadedAt !== null && <> · uploaded {formatTime(slot.uploadedAt)}</>}
              </p>
            ) : (
              detail.manifest === null && (
                <div className="command">
                  <code className="code-block">{command}</code>
                  <CopyButton text={command} label="Copy command" />
                </div>
              )
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TrusteeUpload({
  electionId,
  disabled,
  onUpload,
  onError,
}: {
  electionId: string;
  disabled: boolean;
  onUpload: (key: TrusteePublicKeyWire) => Promise<void>;
  onError: (message: string) => void;
}) {
  const { cfg } = useApp();
  const id = useId();
  const [busy, setBusy] = useState(false);

  const onFile = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = ''; // the same file can be chosen again after a fix
    if (file === undefined) return;
    if (file.size > MAX_KEY_FILE_BYTES) {
      onError('This file is too large to be a trustee public key (.pub.json).');
      return;
    }
    setBusy(true);
    try {
      const text = await file.text();
      // Checked here before anything is sent: a secret share is refused and never leaves the tab.
      const result = parseTrusteeKeyFile(cfg, electionId, text);
      if (!result.ok) {
        onError(result.message);
        return;
      }
      await onUpload(result.key);
    } catch {
      onError('The file could not be read.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="field">
      <label htmlFor={`${id}-file`}>Upload a trustee public key (.pub.json)</label>
      <input
        id={`${id}-file`}
        type="file"
        accept=".json,application/json"
        disabled={disabled || busy}
        aria-describedby={`${id}-hint`}
        onChange={(e) => void onFile(e.currentTarget)}
      />
      <p className="hint" id={`${id}-hint`}>
        {disabled
          ? 'Every trustee has uploaded a key.'
          : 'Each trustee runs the command shown next to their name and sends you the .pub.json ' +
            'file. Never upload a .share.json file: it is the secret share and stays with the ' +
            'trustee (the same goes for the decryption shares upload later).'}
      </p>
    </div>
  );
}

/** TALLYING: the basis per county, the trustees' shares (upload) and Certify. */
function CountAdmin({
  detail,
  verification,
  onUploadShares,
  onCertify,
  onError,
}: {
  detail: ElectionDetail;
  verification: ReturnType<typeof verifyFederalDetail>;
  onUploadShares: (file: TrusteeSharesFile) => Promise<void>;
  onCertify: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const { api, cfg } = useApp();
  const id = useId();
  const [view, setView] = useState<CountView | null>(null);
  const [busy, setBusy] = useState(false);
  const cache = useRef(new Map<string, boolean>());
  const pollNow = usePolling(
    async (isCurrent) => {
      try {
        const next = await api.countView(detail.electionId);
        if (isCurrent()) setView(next);
        return { ok: true, running: false };
      } catch {
        return { ok: false, running: false };
      }
    },
    fixedDelay(COUNT_POLL_MS),
    detail.electionId,
  );
  const count = useMemo(
    () => verifyCount(cfg, verification, view, cache.current),
    [cfg, verification, view],
  );
  const basis = count.basis;
  const manifest = verification.manifest?.ok === true ? verification.manifest.manifest : null;
  const needed = count.trustees.filter((t) => t.status !== 'not_needed');
  const verified = count.trustees.filter((t) => t.status === 'verified').length;

  const onFile = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = '';
    if (file === undefined) return;
    if (file.size > MAX_SHARES_FILE_BYTES) {
      onError("This file is too large to be a trustee's decryption shares (.shares.json).");
      return;
    }
    if (basis === null || !basis.ok || manifest === null) {
      onError('The count basis is not verified in this browser yet, so no shares can be checked.');
      return;
    }
    setBusy(true);
    try {
      const text = await file.text();
      // Checked here before anything is sent: a secret share is refused and never leaves the tab.
      const result = parseSharesFile(cfg, text, {
        electionId: detail.electionId,
        manifest,
        basis: basis.basis,
        basisHash: basis.basisHash,
      });
      if (!result.ok) {
        onError(result.message);
        return;
      }
      await onUploadShares(result.file);
      pollNow();
    } catch {
      onError('The file could not be read.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h3>The count basis</h3>
      {basis === null ? (
        <p role="status">Reading federal's count basis…</p>
      ) : !basis.ok ? (
        <Alert tone="error" title={`Count basis refused in this browser (${basis.reason})`}>
          <p>{basis.detail}</p>
        </Alert>
      ) : (
        <>
          <p className="hint">
            Signed by federal; checked in this browser against federal's key, record 5 and the
            manifest. Basis hash{' '}
            <HashText hash={basis.basisHash} short={shortHash(basis.basisHash)} />
          </p>
          <ul className="plain-list count-list">
            {basis.basis.counties.map((c) => (
              <li key={c.countyId}>{basisCountyText(cfg, c)}</li>
            ))}
          </ul>
        </>
      )}

      <h3>
        Decryption shares:{' '}
        {needed.length === 0 && count.trustees.length > 0
          ? 'not needed'
          : `${verified} of ${count.trustees.length}`}
      </h3>
      <ul className="plain-list">
        {count.trustees.map((t) => {
          const command =
            `npm run trustee:decrypt -- --share <the ${t.trusteeId}.share.json file> ` +
            '--federal <federal URL>';
          return (
            <li key={t.trusteeId} className="trustee-slot">
              <div className="recent-head">
                <strong>
                  {t.name} <span className="hint mono">({t.trusteeId})</span>
                </strong>
                <span
                  className={`badge ${
                    t.status === 'verified' || t.status === 'not_needed'
                      ? 'badge-ok'
                      : t.status === 'invalid'
                        ? 'badge-tier-mismatch'
                        : 'badge-waiting'
                  }`}
                >
                  {t.status === 'verified'
                    ? 'Proofs verified here'
                    : t.status === 'not_needed'
                      ? 'Not needed'
                      : t.status === 'invalid'
                        ? 'Proof refused here'
                        : 'Waiting'}
                </span>
              </div>
              {t.detail !== null && <p className="hint">{t.detail}</p>}
              {t.status === 'waiting' && basis !== null && basis.ok && (
                <div className="command">
                  <code className="code-block">{command}</code>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {count.refusals.length > 0 && (
        <p className="hint">
          Federal refused {count.refusals.length} false upload
          {count.refusals.length === 1 ? '' : 's'} (recorded in its audit trail).
        </p>
      )}
      <div className="field">
        <label htmlFor={`${id}-shares`}>Upload decryption shares (.shares.json)</label>
        <input
          id={`${id}-shares`}
          type="file"
          accept=".json,application/json"
          disabled={busy || basis === null || !basis.ok || needed.length === 0}
          aria-describedby={`${id}-shares-hint`}
          onChange={(e) => void onFile(e.currentTarget)}
        />
        <p className="hint" id={`${id}-shares-hint`}>
          Each trustee runs npm run trustee:decrypt and sends you their &lt;trustee&gt;.shares.json
          file. It is checked in this browser before it is sent (every proof, against the trustee's
          key in the manifest and the basis totals); federal checks every proof again. Never upload
          a .share.json file: it is the secret share and stays with the trustee.
        </p>
      </div>

      <h3>Certify</h3>
      <p>
        Federal fetches every state's and county's published results and certifies only when every
        database that agrees with the count basis published exactly federal's numbers.
      </p>
      <div className="actions">
        <AsyncButton onClick={onCertify} busyLabel="Certifying…">
          Certify
        </AsyncButton>
      </div>
    </>
  );
}

function FinalizeForm({
  enabled,
  onFinalize,
  onError,
}: {
  enabled: boolean;
  onFinalize: (votingWindow: FinalizeManifestRequest) => Promise<void>;
  onError: (message: string) => void;
}) {
  const id = useId();
  const [opensAt, setOpensAt] = useState(() => isoToLocalInput(new Date().toISOString()));
  const [closesAt, setClosesAt] = useState(() =>
    isoToLocalInput(new Date(Date.now() + WEEK_MS).toISOString()),
  );
  const [busy, setBusy] = useState(false);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !enabled) return;
    const opens = localInputToIso(opensAt);
    const closes = localInputToIso(closesAt);
    if (opens === null || closes === null) {
      onError('Enter a valid opening and closing date and time.');
      return;
    }
    if (opens >= closes) {
      onError('The closing time must be after the opening time.');
      return;
    }
    setBusy(true);
    void onFinalize({ opensAt: opens, closesAt: closes }).finally(() => setBusy(false));
  };

  return (
    <form onSubmit={onSubmit} noValidate aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Finalize the manifest</h3>
      <p className="hint">
        Federal builds the manifest from the config and the trustee keys, adds the voting window and
        signs it. It cannot be changed afterwards.
      </p>
      <div className="inline-fields">
        <div className="field">
          <label htmlFor={`${id}-opens`}>Voting opens</label>
          <input
            id={`${id}-opens`}
            type="datetime-local"
            value={opensAt}
            onChange={(e) => setOpensAt(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-closes`}>Voting closes</label>
          <input
            id={`${id}-closes`}
            type="datetime-local"
            value={closesAt}
            onChange={(e) => setClosesAt(e.target.value)}
          />
        </div>
      </div>
      <p className="hint">Times are in your local time zone.</p>
      <div className="actions">
        <button type="submit" disabled={!enabled || busy} aria-busy={busy}>
          {busy ? 'Finalizing…' : 'Finalize manifest'}
        </button>
        {!enabled && <span className="hint">Available once every trustee has uploaded a key.</span>}
      </div>
    </form>
  );
}
