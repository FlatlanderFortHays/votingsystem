// The site's pages, the old URLs that redirect to them, the two-item main navigation and the
// Manage Election sections (site restructure, DESIGN 15). Pure: no DOM, no Vite, so web/test
// covers it. Every redirect target and every in-app link built here is a fixed path from this
// module plus a query string built with encodeURIComponent: no target ever comes from the URL, so
// no open redirect is possible.

export type PageId =
  | 'home'
  | 'vote'
  | 'vote-register'
  | 'vote-sign-in'
  | 'vote-enroll'
  | 'vote-ballot'
  | 'vote-check'
  | 'manage'
  | 'manage-dev'
  | 'manage-admin'
  | 'manage-registrar'
  | 'manage-election'
  | 'manage-enroll';

export const PAGE_PATHS: Readonly<Record<PageId, string>> = {
  home: '/',
  vote: '/vote',
  'vote-register': '/vote/register',
  'vote-sign-in': '/vote/sign-in',
  'vote-enroll': '/vote/enroll',
  'vote-ballot': '/vote/ballot',
  'vote-check': '/vote/check',
  manage: '/manage',
  'manage-dev': '/manage/dev',
  'manage-admin': '/manage/admin',
  'manage-registrar': '/manage/registrar',
  'manage-election': '/manage/election',
  'manage-enroll': '/manage/enroll',
};

/** Old URLs (bookmarks, links in old tabs) -> their new homes. Query strings are kept. */
export const OLD_PATH_REDIRECTS: Readonly<Record<string, string>> = {
  '/register': '/vote/register',
  '/login': '/vote/sign-in',
  '/enroll': '/manage/enroll', // the staff page is the superset: county codes of any role + federal
  '/registrar': '/manage/registrar',
  '/election': '/manage/election',
  '/admin': '/manage/admin',
  '/check': '/vote/check', // Check my vote (DESIGN 10.5; the /audit page is folded into the ballot)
};

const PAGE_BY_PATH: ReadonlyMap<string, PageId> = new Map(
  (Object.entries(PAGE_PATHS) as [PageId, string][]).map(([page, path]) => [path, page]),
);

/** '' -> '/'; trailing slashes dropped except for '/'. Case-sensitive (as today). */
export function normalizePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

export type RouteMatch =
  | { kind: 'page'; page: PageId; path: string }
  | { kind: 'redirect'; to: string }
  | { kind: 'not_found'; path: string };

/**
 * `search` is the raw query ('' or starting with '?'); anything else is treated as ''.
 * A redirect's `to` is always OLD_PATH_REDIRECTS[path] + search: a fixed in-app path, so no
 * open redirect is possible (no target ever comes from the URL).
 */
export function matchRoute(pathname: string, search: string): RouteMatch {
  const path = normalizePath(pathname);
  const page = PAGE_BY_PATH.get(path);
  if (page !== undefined) return { kind: 'page', page, path };
  if (Object.hasOwn(OLD_PATH_REDIRECTS, path)) {
    const query = search.startsWith('?') && search.length > 1 ? search : '';
    return { kind: 'redirect', to: `${OLD_PATH_REDIRECTS[path] as string}${query}` };
  }
  return { kind: 'not_found', path };
}

export interface NavItem {
  to: string;
  label: string;
}

export const NAV: readonly NavItem[] = [
  { to: '/vote', label: 'Vote' },
  { to: '/manage', label: 'Manage Election' },
];

/** 'page' when path === to; 'true' when path starts with `${to}/`; else undefined. */
export function navCurrent(path: string, to: string): 'page' | 'true' | undefined {
  if (path === to) return 'page';
  if (path.startsWith(`${to}/`)) return 'true';
  return undefined;
}

export interface ManageSection {
  page: PageId;
  to: string;
  label: string;
  summary: string;
}

export const MANAGE_SECTIONS: readonly ManageSection[] = [
  {
    page: 'manage-dev',
    to: PAGE_PATHS['manage-dev'],
    label: 'Dev options',
    summary:
      'Test controls for the simulator: randomize an election, simulate registration, and ' +
      'become a county registrar or the election admin yourself.',
  },
  {
    page: 'manage-admin',
    to: PAGE_PATHS['manage-admin'],
    label: 'Election admin',
    summary:
      'The federal election office: create an election, run the key ceremony with the four ' +
      'trustees, open and close voting.',
  },
  {
    page: 'manage-registrar',
    to: PAGE_PATHS['manage-registrar'],
    label: 'County registrar',
    summary:
      "A county's registrar: see applications, issue enrollment codes and recover lost passkeys.",
  },
  {
    page: 'manage-election',
    to: PAGE_PATHS['manage-election'],
    label: 'Election status',
    summary:
      "Every tier side by side, with federal's signed manifest and records verified in your " +
      'browser.',
  },
];

const MANAGE_PAGES: ReadonlySet<PageId> = new Set<PageId>([
  'manage',
  'manage-dev',
  'manage-admin',
  'manage-registrar',
  'manage-election',
  'manage-enroll',
]);

/** manage, manage-dev, manage-admin, manage-registrar, manage-election, manage-enroll */
export function isManagePage(page: PageId): boolean {
  return MANAGE_PAGES.has(page);
}

/** `${path}?k=v&...` with encodeURIComponent on keys and values, insertion order; no '?' if empty. */
export function pathWithQuery(path: string, query: Readonly<Record<string, string>>): string {
  const entries = Object.entries(query);
  if (entries.length === 0) return path;
  const qs = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${path}?${qs}`;
}

/**
 * The fixed flag the Register to vote flow adds when the state answered already_registered, so
 * the sign-in screen repeats "It looks like you are already registered". It carries that one fact
 * and nothing about any application.
 */
export const ALREADY_REGISTERED_NOTICE = 'already-registered';

/** '/vote/sign-in?county=<encoded>' (+ '&notice=already-registered' when asked). */
export function signInPath(countyId: string, notice?: typeof ALREADY_REGISTERED_NOTICE): string {
  return pathWithQuery(
    PAGE_PATHS['vote-sign-in'],
    notice === undefined ? { county: countyId } : { county: countyId, notice },
  );
}

export function hasAlreadyRegisteredNotice(search: URLSearchParams): boolean {
  return search.get('notice') === ALREADY_REGISTERED_NOTICE;
}

/** The voter's code enrollment page (an enrollment or a recovery code from a registrar). */
export function voterEnrollPath(countyId: string): string {
  return pathWithQuery(PAGE_PATHS['vote-enroll'], { county: countyId });
}

/** The staff enrollment page for a county registrar's code. */
export function staffEnrollPath(countyId: string): string {
  return pathWithQuery(PAGE_PATHS['manage-enroll'], { county: countyId });
}

/** The staff enrollment page for a federal (election admin) code. */
export function federalEnrollPath(federalId: string): string {
  return pathWithQuery(PAGE_PATHS['manage-enroll'], { tier: federalId });
}

/** The County registrar console for one county. */
export function registrarPath(countyId: string): string {
  return pathWithQuery(PAGE_PATHS['manage-registrar'], { county: countyId });
}

/** Election status for one election. */
export function electionStatusPath(electionId: string): string {
  return pathWithQuery(PAGE_PATHS['manage-election'], { election: electionId });
}

/** The ballot page for one election at one county (Phase 4b). */
export function ballotPath(countyId: string, electionId: string): string {
  return pathWithQuery(PAGE_PATHS['vote-ballot'], { county: countyId, election: electionId });
}

/** Check my vote, optionally for one county (a receipt carries the county too). */
export function checkVotePath(countyId?: string): string {
  return countyId === undefined
    ? PAGE_PATHS['vote-check']
    : pathWithQuery(PAGE_PATHS['vote-check'], { county: countyId });
}
