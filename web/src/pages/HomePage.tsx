// Home (DESIGN 15; Phase 5a): the two choices, Vote and Simulated elections, then a short
// explainer of how the system works. No map and no tier request: each election's turnout map is on
// its own page.
import { PageTitle } from '../components.js';
import { PAGE_PATHS } from '../lib/routes.js';
import { Link } from '../router.js';

export function HomePage() {
  return (
    <>
      <PageTitle>VotingSystem</PageTitle>
      <p className="lead">
        A simulated online voting system for a CSCI 625 Security and Privacy class project: a
        digital mail-in ballot, where the government may know <em>that</em> you voted but never{' '}
        <em>how</em>. <strong>It is not for real elections</strong>, and every identity in it is
        made up.
      </p>

      <ul className="choice-grid" aria-label="Choose what to do">
        <li className="choice-card">
          <h2>
            <Link to={PAGE_PATHS.vote}>Vote</Link>
          </h2>
          <p>Register for this year or sign in, then vote in an open election.</p>
        </li>
        <li className="choice-card">
          <h2>
            <Link to={PAGE_PATHS.elections}>Simulated elections</Link>
          </h2>
          <p>Create an election, simulate voters, watch the turnout.</p>
        </li>
      </ul>

      <section aria-labelledby="how">
        <h2 id="how">How it works</h2>
        <ol className="how-list">
          <li>
            <strong>Registration, once a year.</strong> You apply at your <strong>county</strong>{' '}
            and check in with your ID. The <strong>state</strong> compares your details with its DMV
            record and makes sure you are not registered twice in that state. The{' '}
            <strong>federal</strong> tier sees only a keyed fingerprint of you (never your name) to
            catch a registration in two states. Registration expires every January 1st; registering
            again renews your account and keeps your passkey.
          </li>
          <li>
            <strong>A passkey instead of a password.</strong> Your device creates it with a one-time
            code; your county only ever stores its public key.
          </li>
          <li>
            <strong>Encrypted in your browser.</strong> Your choice is encrypted on your device
            before it leaves, under a key that four independent trustees hold together.
          </li>
          <li>
            <strong>Three databases record every vote.</strong> Your encrypted ballot goes to your
            county, your state and federal at once, and each signs a confirmation your browser
            checks. Anyone can check later that all three still hold it.
          </li>
          <li>
            <strong>The county forgets who you were.</strong> You vote under an anonymous alias;
            when voting closes, the county deletes which alias belonged to whom.
          </li>
        </ol>
      </section>
    </>
  );
}

export function NotFoundPage() {
  return (
    <>
      <PageTitle>Page not found</PageTitle>
      <p>There is no page at this address.</p>
      <p>
        <Link to="/">Go to the home page</Link>
      </p>
    </>
  );
}
