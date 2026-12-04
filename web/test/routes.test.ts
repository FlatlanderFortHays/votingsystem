// web/src/lib/routes.ts (site restructure A1; Phase 5a): every page path matches its page (with or
// without a trailing slash); every old URL redirects to its new home with the query kept, and never
// to another redirect; nothing that comes from the URL can become a redirect target (no open
// redirect); the two-item nav (Vote, Simulated elections) and its aria-current; the Behind the
// scenes sections; the voting wizard's path with the fixed already-registered flag, a county and an
// election; the election page path; pathWithQuery's encoding.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALREADY_REGISTERED_NOTICE,
  ballotPath,
  checkVotePath,
  electionPagePath,
  electionStatusPath,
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
  voteWizardPath,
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

  it('has the Phase 5a pages', () => {
    assert.equal(PAGE_PATHS.vote, '/vote');
    assert.equal(PAGE_PATHS.elections, '/elections');
    assert.equal(PAGE_PATHS['elections-new'], '/elections/new');
    assert.equal(PAGE_PATHS.election, '/elections/view');
    assert.equal(PAGE_PATHS['vote-check'], '/vote/check');
    assert.equal(PAGE_PATHS['vote-enroll'], '/vote/enroll');
  });

  it('redirects each old path to its new home and keeps the query', () => {
    assert.deepEqual(OLD_PATH_REDIRECTS, {
      '/register': '/vote',
      '/login': '/vote',
      '/enroll': '/manage/enroll',
      '/registrar': '/manage/registrar',
      '/election': '/manage/election',
      '/admin': '/manage/admin',
      '/check': '/vote/check',
      '/vote/register': '/vote',
      '/vote/sign-in': '/vote',
      '/vote/ballot': '/vote',
    });
    for (const [from, to] of Object.entries(OLD_PATH_REDIRECTS)) {
      assert.deepEqual(matchRoute(from, ''), { kind: 'redirect', to });
      assert.deepEqual(matchRoute(`${from}/`, '?county=pine'), {
        kind: 'redirect',
        to: `${to}?county=pine`,
      });
      // every target is a real page (never another redirect: no chains)
      assert.equal(matchRoute(to, '').kind, 'page');
      assert.ok(!Object.hasOwn(OLD_PATH_REDIRECTS, to), to);
    }
    assert.deepEqual(matchRoute('/vote/ballot', '?county=pine&election=e1'), {
      kind: 'redirect',
      to: '/vote?county=pine&election=e1',
    });
    assert.deepEqual(matchRoute('/vote/sign-in', '?county=pine&notice=already-registered'), {
      kind: 'redirect',
      to: '/vote?county=pine&notice=already-registered',
    });
    assert.deepEqual(matchRoute('/register', ''), { kind: 'redirect', to: '/vote' });
    assert.deepEqual(matchRoute('/login', ''), { kind: 'redirect', to: '/vote' });
    assert.deepEqual(matchRoute('/election', '?election=x'), {
      kind: 'redirect',
      to: '/manage/election?election=x',
    });
    assert.deepEqual(matchRoute('/enroll', '?tier=federal'), {
      kind: 'redirect',
      to: '/manage/enroll?tier=federal',
    });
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
      '/elections/x',
      '/elections/view/x',
    ]) {
      const m = matchRoute(path, '?to=https://evil.example');
      assert.equal(m.kind, 'not_found', path);
    }
  });

  it('drops a search that does not start with "?"', () => {
    assert.deepEqual(matchRoute('/register', 'county=pine'), { kind: 'redirect', to: '/vote' });
    assert.deepEqual(matchRoute('/register', '//evil.example'), { kind: 'redirect', to: '/vote' });
    assert.deepEqual(matchRoute('/register', '?'), { kind: 'redirect', to: '/vote' });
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
  it('has exactly Vote and Simulated elections', () => {
    assert.deepEqual(NAV, [
      { to: '/vote', label: 'Vote' },
      { to: '/elections', label: 'Simulated elections' },
    ]);
  });

  it('marks the current item', () => {
    assert.equal(navCurrent('/vote', '/vote'), 'page');
    assert.equal(navCurrent('/vote/check', '/vote'), 'true');
    assert.equal(navCurrent('/elections/new', '/elections'), 'true');
    assert.equal(navCurrent('/elections/view', '/elections'), 'true');
    assert.equal(navCurrent('/votes', '/vote'), undefined);
    assert.equal(navCurrent('/', '/vote'), undefined);
    assert.equal(navCurrent('/manage', '/elections'), undefined);
  });

  it('lists the four Behind the scenes sections, all manage-* pages', () => {
    assert.deepEqual(
      MANAGE_SECTIONS.map((s) => [s.page, s.to, s.label]),
      [
        ['manage-election', '/manage/election', 'Election status'],
        ['manage-admin', '/manage/admin', 'Election admin'],
        ['manage-registrar', '/manage/registrar', 'County registrar'],
        ['manage-dev', '/manage/dev', 'Staff roles'],
      ],
    );
    for (const s of MANAGE_SECTIONS) {
      assert.equal(PAGE_PATHS[s.page], s.to);
      assert.ok(isManagePage(s.page));
      assert.ok(s.summary.length > 20);
    }
  });

  it('knows which pages are behind the scenes', () => {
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

describe('the voting wizard path and query helpers', () => {
  it('builds the wizard path with only the given parts, encoded', () => {
    assert.equal(voteWizardPath(), '/vote');
    assert.equal(voteWizardPath({ county: 'pine' }), '/vote?county=pine');
    assert.equal(voteWizardPath({ election: 'sim-20270101-1' }), '/vote?election=sim-20270101-1');
    assert.equal(
      voteWizardPath({ county: 'a b&c', election: 'x/y', notice: ALREADY_REGISTERED_NOTICE }),
      '/vote?county=a%20b%26c&election=x%2Fy&notice=already-registered',
    );
  });

  it('builds the sign-in path, with the fixed flag only when asked', () => {
    assert.equal(
      signInPath('little-river', ALREADY_REGISTERED_NOTICE),
      '/vote?county=little-river&notice=already-registered',
    );
    assert.equal(signInPath('pine'), '/vote?county=pine');
    assert.equal(signInPath('a b&c'), '/vote?county=a%20b%26c');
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
  });
});

describe('election, ballot and Check my vote paths', () => {
  it('links an election page and its status page by id, encoded', () => {
    assert.equal(electionPagePath('sim-20261201-1'), '/elections/view?election=sim-20261201-1');
    assert.equal(electionPagePath('a&b c'), '/elections/view?election=a%26b%20c');
    assert.equal(
      electionPagePath('sim-20261201-1', 'vote'),
      '/elections/view?election=sim-20261201-1&step=vote',
    );
    assert.equal(electionStatusPath('sim-1'), '/manage/election?election=sim-1');
    assert.deepEqual(matchRoute('/elections/view', '?election=x'), {
      kind: 'page',
      page: 'election',
      path: '/elections/view',
    });
  });

  it('opens a ballot inside the voting wizard', () => {
    assert.equal(
      ballotPath('pine', 'sim-20261202-101500'),
      '/vote?county=pine&election=sim-20261202-101500',
    );
    assert.equal(ballotPath('a&b', 'x y/z'), '/vote?county=a%26b&election=x%20y%2Fz');
    assert.equal(checkVotePath(), '/vote/check');
    assert.equal(checkVotePath('little-river'), '/vote/check?county=little-river');
    assert.equal(checkVotePath('a=b'), '/vote/check?county=a%3Db');
    assert.equal(isManagePage('vote-check'), false);
    assert.equal(isManagePage('election'), false);
  });
});
