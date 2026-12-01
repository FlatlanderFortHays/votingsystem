import type { ReactNode } from 'react';
import { Link, useLocation } from './router.js';
import { AdminPage } from './pages/AdminPage.js';
import { ElectionPage } from './pages/ElectionPage.js';
import { EnrollPage } from './pages/EnrollPage.js';
import { HomePage, NotFoundPage } from './pages/HomePage.js';
import { LoginPage } from './pages/LoginPage.js';
import { RegisterPage } from './pages/RegisterPage.js';
import { RegistrarPage } from './pages/RegistrarPage.js';

const ROUTES: Record<string, () => ReactNode> = {
  '/': () => <HomePage />,
  '/register': () => <RegisterPage />,
  '/enroll': () => <EnrollPage />,
  '/login': () => <LoginPage />,
  '/registrar': () => <RegistrarPage />,
  '/election': () => <ElectionPage />,
  '/admin': () => <AdminPage />,
};

const NAV: readonly { to: string; label: string }[] = [
  { to: '/register', label: 'Register' },
  { to: '/enroll', label: 'Create passkey' },
  { to: '/login', label: 'Sign in' },
  { to: '/registrar', label: 'Registrar' },
  { to: '/election', label: 'Election' },
  { to: '/admin', label: 'Admin' },
];

export function App() {
  const { pathname } = useLocation();
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const page = ROUTES[path];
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
                  <Link to={n.to} aria-current={path === n.to ? 'page' : undefined}>
                    {n.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      </header>
      <main id="main" className="page" key={path}>
        {page !== undefined ? page() : <NotFoundPage />}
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
