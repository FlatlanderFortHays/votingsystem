// Vote -> Check my vote (DESIGN 10.5; Phase 4b spec 5.4), at /vote/check?county=: no sign-in, no
// polling. The voter opens their receipt (its three signed confirmations are verified in this
// browser against the tier keys built into this site, first) or types the tracking code the ballot
// page showed, picks the county, and asks the county, its state and federal what they hold for it.
// Nothing is stored: the receipt is read into memory only.
import { useId, useMemo, useState, type ChangeEvent } from 'react';
import type { Receipt } from '@vs/shared';
import {
  AbortedError,
  checkVote,
  parseReceipt,
  verifyReceipt,
  type CheckLine,
  type TierRole,
} from '@vs/voting-client';
import { useApp } from '../app-context.js';
import {
  Alert,
  AsyncButton,
  CountySelect,
  ErrorAlert,
  NotDeployedNotice,
  PageTitle,
  useCounty,
  useTierDeployed,
} from '../components.js';
import { ROLES } from '../lib/ballot-flow.js';
import {
  checkLineBad,
  checkLineText,
  parseCheckInput,
  TRACKING_CODE_HELP,
} from '../lib/check-vote.js';
import { describeError } from '../lib/messages.js';
import { PAGE_PATHS } from '../lib/routes.js';
import { countyName } from '../lib/tiers.js';
import { tierLineLabels, votingEnv } from '../lib/voting.js';
import { Link } from '../router.js';

const MAX_RECEIPT_BYTES = 64 * 1024;

type ReceiptView =
  { ok: true; receipt: Receipt; problems: string[] } | { ok: false; message: string };

export function CheckVotePage() {
  const { cfg, target } = useApp();
  const env = useMemo(() => votingEnv(cfg, target), [cfg, target]);
  const id = useId();
  const [countyId, setCountyId] = useCounty();
  const deployed = useTierDeployed(countyId);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ReceiptView | null>(null);
  const [lines, setLines] = useState<{
    countyId: string;
    trackingCode: string;
    lines: Record<TierRole, CheckLine>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    setLines(null);
    setError(null);
    const file = e.target.files?.[0];
    if (file === undefined) return;
    if (file.size > MAX_RECEIPT_BYTES) {
      setReceipt({ ok: false, message: 'This file is too large to be a receipt.' });
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      setReceipt({ ok: false, message: 'The file could not be read.' });
      return;
    }
    const parsed = parseReceipt(text);
    if (!parsed.ok) {
      setReceipt({
        ok: false,
        message:
          parsed.reason === 'not_json'
            ? 'This file is not a receipt (it is not JSON).'
            : 'This file is not a valid VotingSystem receipt.',
      });
      return;
    }
    const verified = verifyReceipt(cfg, parsed.receipt);
    setReceipt({ ok: true, receipt: parsed.receipt, problems: verified.problems });
    setCountyId(parsed.receipt.countyId);
    setCode(parsed.receipt.trackingCode);
    setCodeError(null);
  };

  const check = async (): Promise<void> => {
    setError(null);
    setLines(null);
    const parsed = parseCheckInput(code);
    if (!parsed.ok) {
      setCodeError(parsed.message);
      return;
    }
    setCodeError(null);
    try {
      const result = await checkVote(env, { countyId, tc: parsed.tc });
      setLines({ countyId, trackingCode: code.trim(), lines: result });
    } catch (err) {
      if (err instanceof AbortedError) return;
      setError(describeError(err));
    }
  };

  const labels = lines === null ? null : tierLineLabels(cfg, lines.countyId);

  return (
    <>
      <PageTitle>Check my vote</PageTitle>
      <p className="lead">
        Ask your county, your state and federal what they hold for your tracking code. No sign-in is
        needed, and the answers are public: they name an anonymous alias, never you.
      </p>
      {!deployed ? (
        <NotDeployedNotice />
      ) : (
        <>
          <section className="panel" aria-labelledby={`${id}-receipt`}>
            <h2 id={`${id}-receipt`}>From your receipt</h2>
            <div className="field">
              <label htmlFor={`${id}-file`}>Receipt file (vs-receipt-….json)</label>
              <input
                id={`${id}-file`}
                type="file"
                accept="application/json,.json"
                onChange={(e) => void onFile(e)}
              />
            </div>
            <div aria-live="polite">
              {receipt !== null &&
                (receipt.ok ? (
                  receipt.problems.length === 0 ? (
                    <Alert tone="success" title="Receipt verified in this browser">
                      <p>
                        All three confirmations carry a valid signature from{' '}
                        {countyName(cfg, receipt.receipt.countyId)}, its state and federal (checked
                        against the keys built into this site), and all name this tracking code.
                      </p>
                    </Alert>
                  ) : (
                    <Alert tone="error" title="This receipt does not verify">
                      <ul>
                        {receipt.problems.map((pr) => (
                          <li key={pr}>{pr}</li>
                        ))}
                      </ul>
                    </Alert>
                  )
                ) : (
                  <ErrorAlert message={receipt.message} />
                ))}
            </div>
          </section>

          <section className="panel" aria-labelledby={`${id}-code`}>
            <h2 id={`${id}-code`}>Tracking code</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void check();
              }}
            >
              <CountySelect value={countyId} onChange={setCountyId} />
              <div className="field">
                <label htmlFor={`${id}-tc`}>Tracking code</label>
                <input
                  id={`${id}-tc`}
                  className="mono"
                  value={code}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={codeError !== null}
                  aria-describedby={`${id}-tc-help`}
                  onChange={(e) => {
                    setCode(e.target.value);
                    setCodeError(null);
                  }}
                />
                <p className="hint" id={`${id}-tc-help`}>
                  {TRACKING_CODE_HELP}
                </p>
                {codeError !== null && <p className="field-error">{codeError}</p>}
              </div>
              <div className="actions">
                <AsyncButton type="button" onClick={check} busyLabel="Checking…">
                  Check
                </AsyncButton>
              </div>
            </form>
            <div aria-live="polite">
              <ErrorAlert message={error} />
              {lines !== null && labels !== null && (
                <>
                  <h3>What the three databases hold</h3>
                  <ul className="plain-list confirmation-lines">
                    {ROLES.map((r) => {
                      const line = lines.lines[r];
                      return (
                        <li
                          key={r}
                          className={`confirmation-line${checkLineBad(line) ? ' confirmation-bad' : ''}`}
                        >
                          {checkLineText(line, labels[r])}
                        </li>
                      );
                    })}
                  </ul>
                  <p className="hint">
                    Each "Recorded" answer carries the database's signed confirmation, verified in
                    this browser against its key built into this site. "Replaced by a later ballot"
                    means you (or someone with your voting passkey) voted again: only the newest
                    ballot counts.
                  </p>
                </>
              )}
            </div>
          </section>
          <p>
            <Link to={PAGE_PATHS['vote-sign-in']}>Back to your elections</Link>
          </p>
        </>
      )}
    </>
  );
}
