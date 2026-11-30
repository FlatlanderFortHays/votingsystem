// Browser storage: sessionStorage only (never localStorage, never cookies). Sessions live per county
// and role; applicant status handles are kept for this tab. Enrollment codes are never stored.
import {
  IsoTimestampSchema,
  SessionTokenSchema,
  StatusTokenSchema,
  TierIdSchema,
  UuidSchema,
  type PrincipalRole,
} from '@vs/shared';

/** The subset of the Web Storage API used here (tests pass an in-memory shim). */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** window.sessionStorage, or an in-memory store when it is unavailable (private mode, tests). */
export function browserSessionStore(): KeyValueStore {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const probe = 'vs.probe';
      sessionStorage.setItem(probe, '1');
      sessionStorage.removeItem(probe);
      return sessionStorage;
    }
  } catch {
    // fall through to memory
  }
  return memoryStore();
}

export function memoryStore(): KeyValueStore {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function safeGet(store: KeyValueStore, key: string): unknown {
  try {
    const raw = store.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function safeSet(store: KeyValueStore, key: string, value: unknown): void {
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    // storage full or blocked: the page still works for this view
  }
}

function safeRemove(store: KeyValueStore, key: string): void {
  try {
    store.removeItem(key);
  } catch {
    // ignore
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---- sessions ----

export interface StoredSession {
  token: string;
  expiresAt: string; // absolute expiry (ISO)
}

export function sessionKey(countyId: string, role: PrincipalRole): string {
  return `vs.session.${countyId}.${role}`;
}

export function saveSession(
  store: KeyValueStore,
  countyId: string,
  role: PrincipalRole,
  session: StoredSession,
): void {
  safeSet(store, sessionKey(countyId, role), {
    token: session.token,
    expiresAt: session.expiresAt,
  });
}

/** The stored session, or null when missing, malformed or past its absolute expiry. */
export function loadSession(
  store: KeyValueStore,
  countyId: string,
  role: PrincipalRole,
  now: Date,
): StoredSession | null {
  const key = sessionKey(countyId, role);
  const v = safeGet(store, key);
  if (v === null) return null;
  if (
    !isRecord(v) ||
    !SessionTokenSchema.safeParse(v.token).success ||
    !IsoTimestampSchema.safeParse(v.expiresAt).success
  ) {
    safeRemove(store, key);
    return null;
  }
  const session = { token: v.token as string, expiresAt: v.expiresAt as string };
  if (Date.parse(session.expiresAt) <= now.getTime()) {
    safeRemove(store, key);
    return null;
  }
  return session;
}

export function clearSession(store: KeyValueStore, countyId: string, role: PrincipalRole): void {
  safeRemove(store, sessionKey(countyId, role));
}

// ---- applicant status handles ----

export const APPLICATIONS_KEY = 'vs.applications';
export const MAX_SAVED_APPLICATIONS = 20;

export interface SavedApplication {
  countyId: string;
  applicationId: string;
  statusToken: string;
}

function isSavedApplication(v: unknown): v is SavedApplication {
  return (
    isRecord(v) &&
    TierIdSchema.safeParse(v.countyId).success &&
    UuidSchema.safeParse(v.applicationId).success &&
    StatusTokenSchema.safeParse(v.statusToken).success
  );
}

/** Saved handles, newest first; malformed entries are dropped. */
export function loadApplications(store: KeyValueStore): SavedApplication[] {
  const v = safeGet(store, APPLICATIONS_KEY);
  if (!Array.isArray(v)) return [];
  return v.filter(isSavedApplication).map((a) => ({
    countyId: a.countyId,
    applicationId: a.applicationId,
    statusToken: a.statusToken,
  }));
}

/** Adds (or moves to the front) one handle; keeps at most MAX_SAVED_APPLICATIONS. */
export function saveApplication(store: KeyValueStore, app: SavedApplication): SavedApplication[] {
  const next = [
    { countyId: app.countyId, applicationId: app.applicationId, statusToken: app.statusToken },
    ...loadApplications(store).filter((a) => a.applicationId !== app.applicationId),
  ].slice(0, MAX_SAVED_APPLICATIONS);
  safeSet(store, APPLICATIONS_KEY, next);
  return next;
}
