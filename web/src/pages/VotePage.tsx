// Vote (site restructure A3; Phase 4b): the voter's choices, Register to vote, Already registered
// and Check my vote.
// An application this tab is still following (vs.registerFlow) offers to continue it.
import { useMemo } from 'react';
import { useApp } from '../app-context.js';
import { Alert, PageTitle } from '../components.js';
import { PAGE_PATHS } from '../lib/routes.js';
import { resumeApplication } from '../lib/storage.js';
import { Link } from '../router.js';

export function VotePage() {
  const { store } = useApp();
  const resume = useMemo(() => resumeApplication(store), [store]);
  return (
    <>
      <PageTitle>Vote</PageTitle>
      <p className="lead">
        Voting here works like a mail-in ballot, only digital: register once with your county,
        create a passkey, then vote in any open election from this browser.
      </p>
      {resume !== null && !resume.enrolled && (
        <Alert tone="info" title="You have an application in progress">
          <p>
            <Link to={PAGE_PATHS['vote-register']}>Continue registering</Link>
          </p>
        </Alert>
      )}
      <ul className="choice-grid" aria-label="Register, sign in or check your vote">
        <li className="choice-card">
          <h2>
            <Link to={PAGE_PATHS['vote-register']}>Register to vote</Link>
          </h2>
          <p>
            New here? Apply at your county. A simulated registrar checks it within seconds; then you
            create your passkey.
          </p>
        </li>
        <li className="choice-card">
          <h2>
            <Link to={PAGE_PATHS['vote-sign-in']}>Already registered</Link>
          </h2>
          <p>Sign in with your passkey to see the open elections and vote.</p>
        </li>
        <li className="choice-card">
          <h2>
            <Link to={PAGE_PATHS['vote-check']}>Check my vote</Link>
          </h2>
          <p>
            Already voted? Check with your receipt or tracking code that your county, state and
            federal all hold your ballot. No sign-in needed.
          </p>
        </li>
      </ul>
    </>
  );
}
