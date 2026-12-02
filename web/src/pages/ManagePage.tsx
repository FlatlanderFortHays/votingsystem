// Manage Election (site restructure A7): the election officials' side and the dev options. The
// layout adds a sub-navigation of the four sections (Dev options, Election admin, County
// registrar, Election status) above each wrapped page, which keeps its own h1.
import type { ReactNode } from 'react';
import { PageTitle } from '../components.js';
import { TestControls } from '../components/TestControls.js';
import { MANAGE_SECTIONS, type PageId } from '../lib/routes.js';
import { Link } from '../router.js';

export function ManageLayout({ page, children }: { page: PageId; children: ReactNode }) {
  return (
    <>
      <nav aria-label="Manage Election" className="subnav">
        <ul>
          {MANAGE_SECTIONS.map((s) => (
            <li key={s.page}>
              <Link to={s.to} aria-current={s.page === page ? 'page' : undefined}>
                {s.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {children}
    </>
  );
}

export function ManageLandingPage() {
  return (
    <>
      <PageTitle>Manage Election</PageTitle>
      <p className="lead">
        The election officials' side of the demo. Every role here signs in with its own passkey, and
        every action is recorded under that account. Anyone using this demo can take these roles:
        Dev options gives you a one-time code.
      </p>
      <ul className="choice-grid" aria-label="Manage Election sections">
        {MANAGE_SECTIONS.map((s) => (
          <li key={s.page} className="choice-card">
            <h2>
              <Link to={s.to}>{s.label}</Link>
            </h2>
            <p>{s.summary}</p>
          </li>
        ))}
      </ul>
    </>
  );
}

export function DevOptionsPage() {
  return (
    <>
      <PageTitle>Dev options</PageTitle>
      <p className="lead">
        These controls drive the simulator, which stands in for many people at once: simulated
        voters, every county registrar, the federal election admin and the four trustees. It uses
        only the same public APIs as this website.
      </p>
      <TestControls />
    </>
  );
}
