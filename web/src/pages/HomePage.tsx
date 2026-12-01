import { PageTitle } from '../components.js';
import { Link } from '../router.js';

export function HomePage() {
  return (
    <>
      <PageTitle>VotingSystem</PageTitle>
      <p className="lead">
        A simulated online voting system for a CSCI 625 Security and Privacy class project.{' '}
        <strong>It is not for real elections</strong>, and every identity in it is made up.
      </p>

      <ul className="card-grid" aria-label="Pages">
        <li className="card">
          <h2>
            <Link to="/register">Register to vote</Link>
          </h2>
          <p>Apply at your county and check the status of your application.</p>
        </li>
        <li className="card">
          <h2>
            <Link to="/enroll">Create your passkey</Link>
          </h2>
          <p>Use the one-time enrollment code from your registrar to create a passkey.</p>
        </li>
        <li className="card">
          <h2>
            <Link to="/login">Voter sign-in</Link>
          </h2>
          <p>Sign in with your passkey, see your registration and manage your passkeys.</p>
        </li>
        <li className="card">
          <h2>
            <Link to="/registrar">Registrar</Link>
          </h2>
          <p>County staff: check IDs, approve applications and hand out enrollment codes.</p>
        </li>
        <li className="card">
          <h2>
            <Link to="/election">Election status</Link>
          </h2>
          <p>
            Public: all six tiers side by side, with federal's signed manifest verified in your
            browser.
          </p>
        </li>
        <li className="card">
          <h2>
            <Link to="/admin">Election admin</Link>
          </h2>
          <p>Federal election office: create the election, run the key ceremony, open and close.</p>
        </li>
      </ul>

      <section aria-labelledby="how">
        <h2 id="how">How registration works</h2>
        <p>
          You apply at your <strong>county</strong>. A county registrar checks your ID in person and
          approves the application; the county then asks the <strong>state</strong> to compare it
          with the state's DMV record and to make sure you are not already registered in that state.
          The state sends the <strong>federal</strong> tier only a keyed fingerprint of your name,
          date of birth and the last four digits of your SSN, so the federal tier can spot the same
          person registered in two states without ever seeing who you are. Your personal details
          stay at the county and the state. Once you are registered, the registrar gives you a
          one-time enrollment code, and you use it to create a passkey on your own device.
        </p>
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
