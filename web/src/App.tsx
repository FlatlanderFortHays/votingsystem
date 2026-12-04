import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Link, navigate, useLocation } from './router.js';
import { AdminPage } from './pages/AdminPage.js';
import { CheckVotePage } from './pages/CheckVotePage.js';
import { ElectionPage } from './pages/ElectionPage.js';
import { ElectionsPage } from './pages/ElectionsPage.js';
import { ElectionWizardPage } from './pages/ElectionWizardPage.js';
import { EnrollPage } from './pages/EnrollPage.js';
import { HomePage, NotFoundPage } from './pages/HomePage.js';
import { DevOptionsPage, ManageLandingPage, ManageLayout } from './pages/ManagePage.js';
import { NewElectionPage } from './pages/NewElectionPage.js';
import { RegistrarPage } from './pages/RegistrarPage.js';
import { VoteWizardPage } from './pages/VoteWizardPage.js';
import {
  isManagePage,
  matchRoute,
  NAV,
  navCurrent,
  normalizePath,
  type PageId,
} from './lib/routes.js';

// Two choices in the main nav (Phase 5a: Vote, Simulated elections); the brand links Home. The
// staff pages sit under /manage, reached from each election's "Behind the scenes".
const PAGES: Record<PageId, () => ReactNode> = {
  home: () => <HomePage />,
  vote: () => <VoteWizardPage />,
  'vote-enroll': () => <EnrollPage audience="voter" />,
  'vote-check': () => <CheckVotePage />,
  elections: () => <ElectionsPage />,
  'elections-new': () => <NewElectionPage />,
  election: () => <ElectionWizardPage />,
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
