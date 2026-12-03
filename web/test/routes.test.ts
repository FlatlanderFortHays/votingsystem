// web/src/lib/routes.ts (site restructure A1): every page path matches its page (with or without a
// trailing slash); the six old URLs redirect to their new homes with the query kept; nothing that
// comes from the URL can become a redirect target (no open redirect); the two-item nav and its
// aria-current; the Manage Election sections; the sign-in path with the fixed already-registered
// flag; pathWithQuery's encoding. Phase 4b: the ballot page and Check my vote (/check redirects
// there with its query), ballotPath and checkVotePath encoding.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALREADY_REGISTERED_NOTICE,
  ballotPath,
  checkVotePath,
  hasAlreadyRegisteredNotice,
  isManagePage,
  MANAGE_SECTIONS,
  matchRoute,
  NAV,
  navCurrent,
  normalizePath,
  OLD_PATH_REDIRECTS,
  PAGE_PATHS,
  pathWithQuery,
  signInPath,
  type PageId,
} from '../src/lib/routes.js';

const PAGES = Object.entries(PAGE_PATHS) as [PageId, string][];

describe('matchRoute', () => {
  it('matches every page path, with and without a trailing slash', () => {
    assert.equal(PAGES.length, 13);
    for (const [page, path] of PAGES) {
      assert.deepEqual(matchRoute(path, ''), { kind: 'page', page, path });
      assert.deepEqual(matchRoute(`${path}/`, '?x=1'), { kind: 'page', page, path });
      assert.deepEqual(matchRoute(`${path}//`, ''), { kind: 'page', page, path });
    }
    assert.deepEqual(matchRoute('', ''), { kind: 'page', page: 'home', path: '/' });
  });

  it('redirects each old path to its new home and keeps the query', () => {
    assert.deepEqual(OLD_PATH_REDIRECTS, {
      '/register': '/vote/register',
      '/login': '/vote/sign-in',
      '/enroll': '/manage/enroll',
      '/registrar': '/manage/registrar',
      '/election': '/manage/election',
      '/admin': '/manage/admin',
      '/check': '/vote/check',
    });
    for (const [from, to] of Object.entries(OLD_PATH_REDIRECTS)) {
      assert.deepEqual(matchRoute(from, ''), { kind: 'redirect', to });
      assert.deepEqual(matchRoute(`${from}/`, '?county=pine'), {
        kind: 'redirect',
        to: `${to}?county=pine`,
      });
      // every target is a real page
      assert.equal(matchRoute(to, '').kind, 'page');
    }
    assert.deepEqual(matchRoute('/election', '?election=x'), {
      kind: 'redirect',
      to: '/manage/election?election=x',
    });
    assert.deepEqual(matchRoute('/enroll', '?tier=federal'), {
      kind: 'redirect',
      to: '/manage/enroll?tier=federal',
    });
    assert.deepEqual(matchRoute('/login', ''), { kind: 'redirect', to: '/vote/sign-in' });
    assert.deepEqual(matchRoute('/check', '?county=pine'), {
      kind: 'redirect',
      to: '/vote/check?county=pine',
    });
  });

  it('never turns anything else into a redirect (no open redirect)', () => {
    for (const path of [
      '//evil.example',
      '/vote/../admin',
      '/Vote',
      '/vote/x',
      '/register/x',
      '/REGISTER',
      '/__proto__',
      '/constructor',
      'https://evil.example/',
      '/manage/enroll/x',
    ]) {
      const m = matchRoute(path, '?to=https://evil.example');
      assert.equal(m.kind, 'not_found', path);
    }
  });

  it('drops a search that does not start with "?"', () => {
    assert.deepEqual(matchRoute('/register', 'county=pine'), {
      kind: 'redirect',
      to: '/vote/register',
    });
    assert.deepEqual(matchRoute('/register', '//evil.example'), {
      kind: 'redirect',
      to: '/vote/register',
    });
    assert.deepEqual(matchRoute('/register', '?'), { kind: 'redirect', to: '/vote/register' });
  });

  it('normalizes paths', () => {
    assert.equal(normalizePath(''), '/');
    assert.equal(normalizePath('/'), '/');
    assert.equal(normalizePath('///'), '/');
    assert.equal(normalizePath('/vote/'), '/vote');
    assert.equal(normalizePath('/Vote'), '/Vote');
  });
});

describe('navigation', () => {
  it('has exactly Vote and Manage Election', () => {
    assert.deepEqual(NAV, [
      { to: '/vote', label: 'Vote' },
      { to: '/manage', label: 'Manage Election' },
    ]);
  });

  it('marks the current item', () => {
    assert.equal(navCurrent('/vote', '/vote'), 'page');
    assert.equal(navCurrent('/vote/register', '/vote'), 'true');
    assert.equal(navCurrent('/manage/dev', '/manage'), 'true');
    assert.equal(navCurrent('/votes', '/vote'), undefined);
    assert.equal(navCurrent('/', '/vote'), undefined);
    assert.equal(navCurrent('/manage', '/vote'), undefined);
  });

  it('lists the four Manage Election sections, all manage-* pages', () => {
    assert.deepEqual(
      MANAGE_SECTIONS.map((s) => [s.page, s.to, s.label]),
      [
        ['manage-dev', '/manage/dev', 'Dev options'],
        ['manage-admin', '/manage/admin', 'Election admin'],
        ['manage-registrar', '/manage/registrar', 'County registrar'],
        ['manage-election', '/manage/election', 'Election status'],
      ],
    );
    for (const s of MANAGE_SECTIONS) {
      assert.equal(PAGE_PATHS[s.page], s.to);
      assert.ok(isManagePage(s.page));
      assert.ok(s.summary.length > 20);
    }
    assert.equal(
      MANAGE_SECTIONS[0]?.summary,
      'Test controls for the simulator: randomize an election, simulate registration, and become ' +
        'a county registrar or the election admin yourself.',
    );
  });

  it('knows which pages are under Manage Election', () => {
    const manage = PAGES.filter(([page]) => isManagePage(page)).map(([page]) => page);
    assert.deepEqual(manage.sort(), [
      'manage',
      'manage-admin',
      'manage-dev',
      'manage-election',
      'manage-enroll',
      'manage-registrar',
    ]);
    for (const [page, path] of PAGES) {
      assert.equal(isManagePage(page), path.startsWith('/manage'), page);
    }
  });
});

describe('sign-in path and query helpers', () => {
  it('builds the sign-in path, with the fixed flag only when asked', () => {
    assert.equal(
      signInPath('little-river', ALREADY_REGISTERED_NOTICE),
      '/vote/sign-in?county=little-river&notice=already-registered',
    );
    assert.equal(signInPath('pine'), '/vote/sign-in?county=pine');
    assert.equal(signInPath('a b&c'), '/vote/sign-in?county=a%20b%26c');
  });

  it('recognizes only the exact notice value', () => {
    assert.equal(
      hasAlreadyRegisteredNotice(new URLSearchParams('notice=already-registered')),
      true,
    );
    assert.equal(
      hasAlreadyRegisteredNotice(new URLSearchParams('county=pine&notice=already-registered')),
      true,
    );
    for (const q of [
      '',
      'notice=',
      'notice=Already-Registered',
      'notice=already-registered-x',
      'notice=already_registered',
      'already-registered',
    ]) {
      assert.equal(hasAlreadyRegisteredNotice(new URLSearchParams(q)), false, q);
    }
  });

  it('encodes keys and values in insertion order', () => {
    assert.equal(pathWithQuery('/x', {}), '/x');
    assert.equal(pathWithQuery('/x', { county: 'a b&c' }), '/x?county=a%20b%26c');
    assert.equal(pathWithQuery('/x', { 'k&': 'v=', z: '1' }), '/x?k%26=v%3D&z=1');
    assert.equal(
      pathWithQuery('/manage/election', { election: 'sim-20261201-1' }),
      '/manage/election?election=sim-20261201-1',
    );
  });
});

describe('ballot and Check my vote paths (Phase 4b)', () => {
  it('has the two voting pages under /vote', () => {
    assert.equal(PAGE_PATHS['vote-ballot'], '/vote/ballot');
    assert.equal(PAGE_PATHS['vote-check'], '/vote/check');
    assert.deepEqual(matchRoute('/vote/ballot', '?county=pine&election=e1'), {
      kind: 'page',
      page: 'vote-ballot',
      path: '/vote/ballot',
    });
    assert.equal(isManagePage('vote-ballot'), false);
    assert.equal(isManagePage('vote-check'), false);
    assert.equal(navCurrent('/vote/ballot', '/vote'), 'true');
  });

  it('encodes the county and the election of a ballot link', () => {
    assert.equal(
      ballotPath('pine', 'sim-20261202-101500'),
      '/vote/ballot?county=pine&election=sim-20261202-101500',
    );
    assert.equal(ballotPath('a&b', 'x y/z'), '/vote/ballot?county=a%26b&election=x%20y%2Fz');
    assert.equal(checkVotePath(), '/vote/check');
    assert.equal(checkVotePath('little-river'), '/vote/check?county=little-river');
    assert.equal(checkVotePath('a=b'), '/vote/check?county=a%3Db');
  });
});
