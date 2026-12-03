import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Link, navigate, useLocation } from './router.js';
import { AdminPage } from './pages/AdminPage.js';
import { BallotPage } from './pages/BallotPage.js';
import { CheckVotePage } from './pages/CheckVotePage.js';
import { ElectionPage } from './pages/ElectionPage.js';
import { EnrollPage } from './pages/EnrollPage.js';
import { HomePage, NotFoundPage } from './pages/HomePage.js';
import { DevOptionsPage, ManageLandingPage, ManageLayout } from './pages/ManagePage.js';
import { RegistrarPage } from './pages/RegistrarPage.js';
import { VotePage } from './pages/VotePage.js';
import { VoteRegisterPage } from './pages/VoteRegisterPage.js';
import { VoteSignInPage } from './pages/VoteSignInPage.js';
import {
  isManagePage,
  matchRoute,
  NAV,
  navCurrent,
  normalizePath,
  type PageId,
} from './lib/routes.js';

// Site restructure A1: two choices in the main nav (Vote, Manage Election); the brand links Home.
const PAGES: Record<PageId, () => ReactNode> = {
  home: () => <HomePage />,
  vote: () => <VotePage />,
  'vote-register': () => <VoteRegisterPage />,
  'vote-sign-in': () => <VoteSignInPage />,
  'vote-enroll': () => <EnrollPage audience="voter" />,
  'vote-ballot': () => <BallotPage />,
  'vote-check': () => <CheckVotePage />,
  manage: () => <ManageLandingPage />,
  'manage-dev': () => <DevOptionsPage />,
  'manage-admin': () => <AdminPage />,
  'manage-registrar': () => <RegistrarPage />,
  'manage-election': () => <ElectionPage />,
  'manage-enroll': () => <EnrollPage audience="staff" />,
};

/** An old URL: replaces itself with its new home once (a fixed in-app path, see lib/routes.ts). */
function Redirect({ to }: { to: string }) {
  const done = useRef(false);
  useLayoutEffect(() => {
    if (done.current) return;
    done.current = true;
    navigate(to, { replace: true });
  }, [to]);
  return null;
}

export function App() {
  const { pathname, search } = useLocation();
  const query = search.toString();
  const match = matchRoute(pathname, query === '' ? '' : `?${query}`);
  const path = match.kind === 'redirect' ? normalizePath(pathname) : match.path;

  let content: ReactNode;
  if (match.kind === 'redirect') {
    content = <Redirect to={match.to} />;
  } else if (match.kind === 'page') {
    const page = PAGES[match.page]();
    content = isManagePage(match.page) ? (
      <ManageLayout page={match.page}>{page}</ManageLayout>
    ) : (
      page
    );
  } else {
    content = <NotFoundPage />;
  }

  return (
    <>
      {/* DESIGN 15: on every page, fixed above the header; the body is padded so it hides nothing. */}
      <div className="sim-banner">
        <p>
          <strong>SIMULATION</strong> – not a real election
        </p>
      </div>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="site-header">
        <div className="header-inner">
          <Link to="/" className="brand">
            VotingSystem
          </Link>
          <nav aria-label="Main">
            <ul>
              {NAV.map((n) => (
                <li key={n.to}>
                  <Link to={n.to} aria-current={navCurrent(path, n.to)}>
                    {n.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      </header>
      <main id="main" className="page" key={path}>
        {content}
      </main>
      <footer className="site-footer">
        <p>
          Simulation for a CSCI 625 class project. Not for real elections. ·{' '}
          <a href="https://github.com/FlatlanderFortHays/votingsystem">Source code on GitHub</a>
        </p>
      </footer>
    </>
  );
}
