// Creating a passkey with a one-time code (site restructure A6). Two audiences:
// - voter (/vote/enroll): an enrollment or recovery code from the voter's county registrar;
// - staff (/manage/enroll): a code from Become a registrar / Become election admin (Dev options) or
//   from `npm run admin:bootstrap`, for a county (any role) or the federal election office.
// The code is never stored: it goes once to the tier, and the input is cleared on success. The
// enrollment passphrase (voters only): a 16-character code from a letter, or any code the county
// says is bound to one, also needs the passphrase chosen when registering; it is checked in this
// browser and never leaves it (PassphraseEntry). Staff codes never need one.
import { useId, useState, type FormEvent } from 'react';
import { findTier, type PasskeyRegisterVerifyResponse } from '@vs/shared';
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
import { ENROLLMENT_CODE_PLACEHOLDER, formatEnrollmentCodeInput } from '../lib/codes.js';
import { enrollWithCode, NO_PROVER } from '../lib/enroll.js';
import { PASSPHRASE_ENROLL_HINT } from '../lib/passphrase.js';
import { countyName } from '../lib/tiers.js';
import {
  isPassphraseEntryError,
  PassphraseEnrollFields,
  usePassphraseEnrollment,
} from '../components/PassphraseEntry.js';
import { ApiError } from '../lib/api.js';
import { describeError } from '../lib/messages.js';
import { PAGE_PATHS, registrarPath, signInPath } from '../lib/routes.js';
import { createPasskey, passkeysSupported } from '../lib/webauthn.js';

export type EnrollAudience = 'voter' | 'staff';

const TITLES: Record<EnrollAudience, string> = {
  voter: 'Create your passkey with a code',
  staff: 'Create a staff passkey',
};

const LEADS: Record<EnrollAudience, string> = {
  voter:
    'Enter the one-time code a county registrar gave you: an enrollment code, or a recovery code ' +
    'after a lost passkey. A code from a letter has 16 characters, needs the passphrase you chose ' +
    'when you registered, and expires 14 days after it is issued; a code from the office has 12 ' +
    'characters and expires after 15 minutes. Your device then creates a passkey for this site, ' +
    'protected by your PIN, fingerprint or face.',
  staff:
    'Enter the one-time code from Become a registrar or Become election admin (Behind the ' +
    'scenes, Staff roles), or from npm run admin:bootstrap. Your device then creates a passkey for this ' +
    'site, protected by your PIN, fingerprint or face. Codes work once and expire 15 minutes ' +
    'after they are issued.',
};

export function EnrollPage({ audience }: { audience: EnrollAudience }) {
  const { cfg, api } = useApp();
  const id = useId();
  const [countyId, setCountyId] = useCounty();
  // Staff only: where the code came from, a county (default) or the federal election office.
  const [tierParam, setTierParam] = useQueryParam('tier');
  const federal = audience === 'staff' && tierParam === cfg.federal.id;
  const tierId = federal ? cfg.federal.id : countyId;
  const deployed = useTierDeployed(tierId);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{
    tierId: string;
    result: PasskeyRegisterVerifyResponse;
  } | null>(null);

  const passphrase = usePassphraseEnrollment();

  const enroll = async () => {
    setError(null);
    try {
      const result =
        audience === 'voter'
          ? await passphrase.enroll(api, tierId, code, createPasskey)
          : await enrollWithCode(api, tierId, code, createPasskey, {
              audience: 'staff',
              passphrase: null,
              prove: NO_PROVER,
            });
      setCode(''); // single use: never kept
      setDone({ tierId, result });
    } catch (err) {
      // The passphrase field shows its own error (none typed, or the county asked for one); a
      // wrong passphrase is said at the field too.
      if (isPassphraseEntryError(err)) return;
      if (audience === 'voter' && err instanceof ApiError && err.code === 'passphrase_mismatch') {
        return;
      }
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
    const [next, nextLabel] =
      result.role === 'admin'
        ? [PAGE_PATHS['manage-admin'], 'Go to the Election admin page']
        : result.role === 'registrar'
          ? [registrarPath(done.tierId), 'Go to the County registrar page']
          : [signInPath(done.tierId), 'Sign in to vote'];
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
      <PageTitle>{TITLES[audience]}</PageTitle>
      <p className="lead">{LEADS[audience]}</p>
      {audience === 'staff' && (
        <fieldset className="choice">
          <legend>Which office is the account at?</legend>
          <div className="radio">
            <input
              id={`${id}-county`}
              type="radio"
              name={`${id}-where`}
              checked={!federal}
              onChange={() => setTierParam('county')}
            />
            <label htmlFor={`${id}-county`}>A county</label>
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
      )}
      {!federal && (
        <CountySelect
          value={countyId}
          onChange={setCountyId}
          label={audience === 'voter' ? 'Your county' : 'County'}
        />
      )}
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
              placeholder={audience === 'voter' ? ENROLLMENT_CODE_PLACEHOLDER : 'XXXX-XXXX-XXXX'}
              aria-describedby={`${id}-code-hint`}
              onChange={(e) => setCode(formatEnrollmentCodeInput(e.target.value))}
            />
            <p className="hint" id={`${id}-code-hint`}>
              Upper or lower case; spaces and hyphens are ignored.
            </p>
          </div>
          {audience === 'voter' && (
            <PassphraseEnrollFields
              p={passphrase}
              typed={code}
              county={countyName(cfg, tierId)}
              disabled={busy}
              hint={PASSPHRASE_ENROLL_HINT}
            />
          )}
          <div aria-live="polite">
            <ErrorAlert message={error} />
          </div>
          <div className="actions">
            <button type="submit" disabled={busy} aria-busy={busy}>
              {busy
                ? passphrase.checking !== null
                  ? passphrase.checking.text
                  : 'Waiting for your device…'
                : 'Create passkey'}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
