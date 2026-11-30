import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  APPLICATIONS_KEY,
  MAX_SAVED_APPLICATIONS,
  browserSessionStore,
  clearSession,
  loadApplications,
  loadSession,
  memoryStore,
  saveApplication,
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
