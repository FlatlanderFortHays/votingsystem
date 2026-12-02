import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  APPLICATIONS_KEY,
  MAX_SAVED_APPLICATIONS,
  REGISTER_FLOW_KEY,
  browserSessionStore,
  clearRegisterFlow,
  clearSession,
  loadApplications,
  loadRegisterFlow,
  loadSession,
  memoryStore,
  resumeApplication,
  saveApplication,
  saveRegisterFlow,
  saveSession,
  sessionKey,
  type KeyValueStore,
} from '../src/lib/storage.js';

const TOKEN = 'B'.repeat(42) + 'A';
const NOW = new Date('2026-11-30T12:00:00.000Z');
const LATER = '2026-11-30T20:00:00.000Z';
const EARLIER = '2026-11-30T11:59:59.000Z';

/** A sessionStorage shim that also records keys, to prove nothing else is written. */
function shim(): KeyValueStore & { keys(): string[] } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    keys: () => [...map.keys()],
  };
}

describe('session storage', () => {
  it('stores per county and role under vs.session.<county>.<role>', () => {
    const s = shim();
    saveSession(s, 'pine', 'voter', { token: TOKEN, expiresAt: LATER });
    assert.deepEqual(s.keys(), ['vs.session.pine.voter']);
    assert.equal(sessionKey('cedar', 'registrar'), 'vs.session.cedar.registrar');
    assert.deepEqual(loadSession(s, 'pine', 'voter', NOW), { token: TOKEN, expiresAt: LATER });
    assert.equal(loadSession(s, 'pine', 'registrar', NOW), null);
    assert.equal(loadSession(s, 'cedar', 'voter', NOW), null);
  });

  it('drops expired and malformed sessions', () => {
    const s = shim();
    saveSession(s, 'pine', 'voter', { token: TOKEN, expiresAt: EARLIER });
    assert.equal(loadSession(s, 'pine', 'voter', NOW), null);
    assert.deepEqual(s.keys(), []);

    s.setItem(sessionKey('pine', 'voter'), '{not json');
    assert.equal(loadSession(s, 'pine', 'voter', NOW), null);
    s.setItem(sessionKey('pine', 'voter'), JSON.stringify({ token: 'short', expiresAt: LATER }));
    assert.equal(loadSession(s, 'pine', 'voter', NOW), null);
    assert.deepEqual(s.keys(), []);
  });

  it('clears on demand', () => {
    const s = shim();
    saveSession(s, 'pine', 'registrar', { token: TOKEN, expiresAt: LATER });
    clearSession(s, 'pine', 'registrar');
    assert.equal(loadSession(s, 'pine', 'registrar', NOW), null);
  });

  it('survives a store that throws', () => {
    const broken: KeyValueStore = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    saveSession(broken, 'pine', 'voter', { token: TOKEN, expiresAt: LATER });
    assert.equal(loadSession(broken, 'pine', 'voter', NOW), null);
    assert.deepEqual(loadApplications(broken), []);
  });

  it('falls back to memory when sessionStorage does not exist (Node)', () => {
    const s = browserSessionStore();
    s.setItem('k', 'v');
    assert.equal(s.getItem('k'), 'v');
    assert.equal(memoryStore().getItem('k'), null);
  });
});

describe('saved applications', () => {
  it('keeps newest first, de-duplicates and caps the list', () => {
    const s = shim();
    const ids = Array.from({ length: MAX_SAVED_APPLICATIONS + 3 }, () => randomUUID());
    for (const applicationId of ids) {
      saveApplication(s, { countyId: 'pine', applicationId, statusToken: TOKEN });
    }
    let list = loadApplications(s);
    assert.equal(list.length, MAX_SAVED_APPLICATIONS);
    assert.equal(list[0]?.applicationId, ids.at(-1));

    const again = ids.at(-5) as string;
    list = saveApplication(s, { countyId: 'pine', applicationId: again, statusToken: TOKEN });
    assert.equal(list[0]?.applicationId, again);
    assert.equal(list.filter((a) => a.applicationId === again).length, 1);
    assert.deepEqual(s.keys(), [APPLICATIONS_KEY]);
  });

  it('drops malformed entries', () => {
    const s = shim();
    const good = { countyId: 'pine', applicationId: randomUUID(), statusToken: TOKEN };
    s.setItem(
      APPLICATIONS_KEY,
      JSON.stringify([good, { countyId: 'pine' }, 'x', { ...good, statusToken: 'nope' }]),
    );
    assert.deepEqual(loadApplications(s), [good]);
    s.setItem(APPLICATIONS_KEY, '{}');
    assert.deepEqual(loadApplications(s), []);
  });
});

describe('the Register to vote flow marker (site restructure A4.6)', () => {
  it('round-trips and writes only { applicationId, enrolled }', () => {
    const s = shim();
    const applicationId = randomUUID();
    saveRegisterFlow(s, { applicationId, enrolled: false });
    assert.deepEqual(s.keys(), [REGISTER_FLOW_KEY]);
    assert.equal(REGISTER_FLOW_KEY, 'vs.registerFlow');
    assert.deepEqual(loadRegisterFlow(s), { applicationId, enrolled: false });
    // Extra fields given by a caller are not written (never a token or a code).
    saveRegisterFlow(s, {
      applicationId,
      enrolled: true,
      statusToken: TOKEN,
      code: 'ABCD-EFGH-JKMN',
    } as never);
    assert.deepEqual(JSON.parse(s.getItem(REGISTER_FLOW_KEY) ?? ''), {
      applicationId,
      enrolled: true,
    });
    clearRegisterFlow(s);
    assert.equal(loadRegisterFlow(s), null);
    assert.deepEqual(s.keys(), []);
  });

  it('removes malformed markers', () => {
    const id = randomUUID();
    for (const bad of [
      '{not json',
      JSON.stringify({ applicationId: id, enrolled: true }) + 'junk',
      JSON.stringify({ applicationId: id, enrolled: 'yes' }),
      JSON.stringify({ applicationId: 42, enrolled: false }),
      JSON.stringify({ applicationId: 'not-a-uuid', enrolled: false }),
      JSON.stringify({ applicationId: id }),
      JSON.stringify({ applicationId: id, enrolled: false, statusToken: TOKEN }),
      JSON.stringify([id, false]),
      'null',
    ]) {
      const s = shim();
      s.setItem(REGISTER_FLOW_KEY, bad);
      assert.equal(loadRegisterFlow(s), null, bad);
      assert.deepEqual(s.keys(), [], bad);
    }
  });

  it('resumes the marked application with its saved token, else clears the marker', () => {
    const s = shim();
    const mine = { countyId: 'pine', applicationId: randomUUID(), statusToken: TOKEN };
    const other = { countyId: 'cedar', applicationId: randomUUID(), statusToken: TOKEN };
    assert.equal(resumeApplication(s), null);
    saveApplication(s, mine);
    saveApplication(s, other);
    saveRegisterFlow(s, { applicationId: mine.applicationId, enrolled: false });
    assert.deepEqual(resumeApplication(s), { app: mine, enrolled: false });
    saveRegisterFlow(s, { applicationId: mine.applicationId, enrolled: true });
    assert.deepEqual(resumeApplication(s), { app: mine, enrolled: true });

    // The marked application is no longer saved (another tab's marker, or a cleared list).
    saveRegisterFlow(s, { applicationId: randomUUID(), enrolled: false });
    assert.equal(resumeApplication(s), null);
    assert.equal(s.getItem(REGISTER_FLOW_KEY), null);
    assert.deepEqual(s.keys(), [APPLICATIONS_KEY]);
  });

  it('survives a store that throws', () => {
    const broken: KeyValueStore = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    saveRegisterFlow(broken, { applicationId: randomUUID(), enrolled: false });
    assert.equal(loadRegisterFlow(broken), null);
    assert.equal(resumeApplication(broken), null);
    clearRegisterFlow(broken);
  });
});
