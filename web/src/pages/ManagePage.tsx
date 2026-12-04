// Behind the scenes (site restructure A7; Phase 5a): the staff pages, reached from each simulated
// election's page rather than the main menu. The layout adds a sub-navigation of the four sections
// (Election status, Election admin, County registrar, Staff roles) above each wrapped page, which
// keeps its own h1.
import type { ReactNode } from 'react';
import { PageTitle } from '../components.js';
import { TestControls } from '../components/TestControls.js';
import { MANAGE_SECTIONS, PAGE_PATHS, type PageId } from '../lib/routes.js';
import { Link } from '../router.js';

export function ManageLayout({ page, children }: { page: PageId; children: ReactNode }) {
  return (
    <>
      <nav aria-label="Behind the scenes" className="subnav">
        <ul>
          <li>
            <Link to={PAGE_PATHS.manage} aria-current={page === 'manage' ? 'page' : undefined}>
              Behind the scenes
            </Link>
          </li>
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
      <PageTitle>Behind the scenes</PageTitle>
      <p className="lead">
        The election officials' side of the demo. Every role here signs in with its own passkey, and
        every action is recorded under that account. Anyone using this demo can take these roles:
        Staff roles gives you a one-time code. The simulated elections themselves are run from{' '}
        <Link to={PAGE_PATHS.elections}>Simulated elections</Link>.
      </p>
      <ul className="choice-grid" aria-label="Behind the scenes sections">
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
      <PageTitle>Staff roles</PageTitle>
      <p className="lead">
        The simulator stands in for many people at once: simulated voters, every county registrar,
        the federal election admin and the four trustees. Here you can take a staff role yourself,
        and see what the simulated registrar is doing.
      </p>
      <TestControls />
    </>
  );
}
