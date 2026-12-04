// The staff roles panel (DESIGN 15, 20; hosting spec 5.3; Phase 5a: under Behind the scenes, Staff
// roles, read from GET /sim/status/v5). The simulator's setup, "Become a registrar" and "Become
// election admin" (a one-time bootstrap code, shown once: it lives only in this component's state,
// never in a URL, storage or a log, and is gone when the panel unmounts), what the automatic
// simulated registrar is doing (counts only), and the limits of the shared demo. The job buttons
// (New election, Simulate registration, voting, closing) live on the election wizard's pages.
import { useId, useState } from 'react';
import {
  listCounties,
  type SimAccessGrant,
  type SimAutoApprove,
  type SimStatusV5,
} from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  CopyButton,
  CountySelect,
  NotDeployedNotice,
  formatRemaining,
  useNow,
} from '../components.js';
import { describeError } from '../lib/messages.js';
import { autoApproveText, grantNextSteps, limitsDescription } from '../lib/sim.js';
import { countyName } from '../lib/tiers.js';
import { Link } from '../router.js';
import { useSimStatus } from '../use-sim-status.js';
import { PausedNote, SimStatusNotice } from './SimJob.js';

type GrantRequest = { role: 'registrar'; countyId: string } | { role: 'admin' };

export function TestControls() {
  const sim = useSimStatus();
  // The newest grant, shown once. Held here so a status poll that fails for a moment does not
  // wipe it; it still disappears when the panel unmounts.
  const [grant, setGrant] = useState<SimAccessGrant | null>(null);
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);

  if (!sim.client.available) return <NotDeployedNotice />;

  const requestGrant = async (req: GrantRequest): Promise<void> => {
    if (grantBusy) return;
    setGrantBusy(true);
    setGrantError(null);
    setGrant(null); // a new request replaces the code shown before
    try {
      const g =
        req.role === 'registrar'
          ? await sim.client.becomeRegistrar(req.countyId)
          : await sim.client.becomeAdmin();
      setGrant(g);
      sim.pollNow(); // refresh the grant counts
    } catch (err) {
      setGrantError(describeError(err));
    } finally {
      setGrantBusy(false);
    }
  };

  const status = sim.status;
  if (status === null) return <SimStatusNotice failed={sim.failed} failure={sim.failure} />;
  return (
    <PanelBody
      status={status}
      paused={sim.paused}
      access={{
        grant,
        busy: grantBusy,
        error: grantError,
        onRequest: requestGrant,
        onDismiss: () => setGrant(null),
      }}
    />
  );
}

interface AccessProps {
  grant: SimAccessGrant | null;
  busy: boolean;
  error: string | null;
  onRequest: (req: GrantRequest) => Promise<void>;
  onDismiss: () => void;
}

function PanelBody({
  status,
  paused,
  access,
}: {
  status: SimStatusV5;
  paused: number | null;
  access: AccessProps;
}) {
  const id = useId();
  const registrarsReady = status.setup.registrars.filter((r) => r.ready).length;
  const isPublic = status.mode === 'public';
  return (
    <section className="panel test-controls" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>The simulator</h2>
      <PausedNote paused={paused} />
      {isPublic ? (
        <>
          <p className="hint">
            The simulator on the server is <strong>shared by everyone using this demo</strong>: what
            you start, every other visitor sees, and what they start, you see. Anyone may use it;
            rate limits, not a password, keep it usable.
          </p>
          {status.limits !== null && (
            <details className="sim-limits">
              <summary>Limits on this shared demo</summary>
              <ul>
                {limitsDescription(status.limits).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      ) : (
        <p className="hint">
          This is the local simulator started by <code>npm run demo</code>.
        </p>
      )}
      <p>
        <strong>Simulator setup: </strong>
        {status.ready ? (
          <span className="badge badge-ok">Ready</span>
        ) : (
          <span className="badge badge-waiting">Not ready</span>
        )}{' '}
        <span className="hint">
          Admin {status.setup.admin ? 'signed in' : 'not signed in'} · registrars {registrarsReady}{' '}
          of {status.setup.registrars.length} · demo year {status.year.current}
        </span>
      </p>
      {!status.ready && (
        <p className="hint">
          Every job on an election's page (<Link to="/elections">Simulated elections</Link>) first
          finishes the setup, so starting one also retries it.
        </p>
      )}
      <AutoApproveView autoApprove={status.autoApprove} />
      {(status.codesWaiting > 0 || status.checkInsWaiting > 0) && (
        <p className="hint">
          {status.codesWaiting} enrollment code{status.codesWaiting === 1 ? '' : 's'} waiting for
          their applicants; {status.checkInsWaiting} DMV check-in
          {status.checkInsWaiting === 1 ? '' : 's'} held. Each applicant sees their own code only in
          the voting wizard of the browser tab that applied.
        </p>
      )}
      {status.access.available && <AccessControls status={status} access={access} />}
    </section>
  );
}

/** Become a registrar (pick a county) or the election admin: a one-time code, shown once. */
function AccessControls({ status, access }: { status: SimStatusV5; access: AccessProps }) {
  const { cfg } = useApp();
  const id = useId();
  const firstCounty = listCounties(cfg)[0]?.id ?? '';
  const [countyId, setCountyId] = useState(firstCounty);
  const { registrarGrants, adminGrants, remaining } = status.access;
  const none = remaining === 0;

  return (
    <section className="sim-access" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Try the staff roles</h3>
      <p className="hint">
        Each button creates a new staff account and gives you its one-time code, so you can create
        your own passkey for it and use the registrar or admin pages yourself. Every action such an
        account takes is recorded under its account id.
      </p>
      <div className="sim-action-row">
        <CountySelect
          value={countyId}
          onChange={setCountyId}
          label="County"
          disabled={access.busy}
        />
        <button
          type="button"
          disabled={access.busy || none || countyId === ''}
          aria-busy={access.busy}
          onClick={() => void access.onRequest({ role: 'registrar', countyId })}
        >
          Become a registrar
        </button>
      </div>
      <div className="sim-action-row">
        <button
          type="button"
          disabled={access.busy || none}
          aria-busy={access.busy}
          onClick={() => void access.onRequest({ role: 'admin' })}
        >
          Become election admin
        </button>
      </div>
      <p className="hint">
        Handed out so far: {registrarGrants} registrar{registrarGrants === 1 ? '' : 's'},{' '}
        {adminGrants} admin{adminGrants === 1 ? '' : 's'}; {remaining} more until the demo is reset.
      </p>
      <div aria-live="polite">
        {access.error !== null && (
          <div className="alert alert-error" role="alert">
            <p>{access.error}</p>
          </div>
        )}
        {access.grant !== null && <GrantView grant={access.grant} onDismiss={access.onDismiss} />}
      </div>
    </section>
  );
}

function GrantView({ grant, onDismiss }: { grant: SimAccessGrant; onDismiss: () => void }) {
  const { cfg } = useApp();
  const now = useNow(1000);
  const left = Date.parse(grant.expiresAt) - now;
  const steps = grantNextSteps(grant);
  const who =
    grant.role === 'registrar'
      ? `a registrar of ${countyName(cfg, grant.tierId)}`
      : 'the federal election admin';
  return (
    <div className="alert alert-success" role="status">
      <p className="alert-title">You are now {who}</p>
      <p>
        Your one-time code (shown only here, only now):{' '}
        <code className="mono sim-code-value">{grant.code}</code> <CopyButton text={grant.code} />{' '}
        <span className="hint countdown">
          {left > 0 ? `expires in ${formatRemaining(left)}` : 'expired'}
        </span>
      </p>
      <p className="hint">
        Account id <span className="mono">{grant.principalId}</span>: everything this account does
        is recorded under it.
      </p>
      <p>
        <strong>Copy the code first:</strong> it is shown only here and cannot be fetched again.
      </p>
      <ol>
        <li>
          {/* A new tab (review F5): this panel, and the code, stay open here. */}
          <a {...steps.enrollLink}>Create a passkey</a> with this code
          {grant.role === 'registrar'
            ? ` (county: ${countyName(cfg, grant.tierId)})`
            : ' (federal)'}{' '}
          (opens in a new tab).
        </li>
        <li>
          Then open the{' '}
          <Link to={steps.consolePath}>
            {grant.role === 'registrar' ? 'County registrar page' : 'Election admin page'}
          </Link>{' '}
          and sign in with that passkey.
        </li>
      </ol>
      {grant.role === 'admin' && (
        <p className="hint">
          Running a key ceremony yourself on the Election admin page needs trustee key files (made
          with the trustee tool of a local checkout). New election on Simulated elections runs a
          whole ceremony, trustee keys included, for you.
        </p>
      )}
      <p>
        <button type="button" className="button-secondary" onClick={onDismiss}>
          Hide the code
        </button>
      </p>
    </div>
  );
}

/** The automatic simulated registrar: what it does and its last check (counts only). */
function AutoApproveView({ autoApprove }: { autoApprove: SimAutoApprove }) {
  const now = useNow(1000);
  const text = autoApproveText(autoApprove, now);
  return (
    <div className="sim-auto-approve">
      <h3>Simulated registrar</h3>
      <p>{text.summary}</p>
      {text.detail !== null && <p className="hint">{text.detail}</p>}
      {text.problem !== null && <p className="hint">{text.problem}</p>}
    </div>
  );
}
