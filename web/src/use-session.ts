// Passkey sign-in and the per-county, per-role session (Bearer token in sessionStorage only).
import { useCallback, useEffect, useState } from 'react';
import type { LoginVerifyResponse, PrincipalRole, SessionView } from '@vs/shared';
import { useApp } from './app-context.js';
import { clearSession, loadSession, saveSession } from './lib/storage.js';
import { getPasskeyAssertion } from './lib/webauthn.js';
import { isSessionEnded } from './lib/messages.js';

export interface ActiveSession {
  token: string;
  view: SessionView;
}

export interface SessionState {
  /** The signed-in session for this county and role, if any. */
  session: ActiveSession | null;
  /** True while a stored session is being checked with the server. */
  checking: boolean;
  /** Set when a stored session turned out to be expired. */
  ended: boolean;
  /**
   * Passkey sign-in (discoverable, no username). Stores the session under the role the server
   * returned; it becomes `session` only when that role matches this hook's role.
   */
  signIn: () => Promise<LoginVerifyResponse>;
  signOut: () => Promise<void>;
  /** Forget the session after the server answered 401. */
  expire: () => void;
}

export function useSession(countyId: string, role: PrincipalRole): SessionState {
  const { api, store } = useApp();
  const [session, setSession] = useState<ActiveSession | null>(null);
  const [checking, setChecking] = useState(false);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSession(null);
    setEnded(false);
    const stored = loadSession(store, countyId, role, new Date());
    if (stored === null) return;
    setChecking(true);
    api
      .getSession(countyId, stored.token)
      .then((view) => {
        if (cancelled) return;
        if (view.role !== role || view.countyId !== countyId) {
          clearSession(store, countyId, role);
          return;
        }
        setSession({ token: stored.token, view });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isSessionEnded(err)) {
          clearSession(store, countyId, role);
          setEnded(true);
        }
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, store, countyId, role]);

  const signIn = useCallback(async () => {
    const { challengeId, options } = await api.loginOptions(countyId);
    const response = await getPasskeyAssertion(options);
    const result = await api.loginVerify(countyId, challengeId, response);
    saveSession(store, countyId, result.session.role, {
      token: result.token,
      expiresAt: result.session.expiresAt,
    });
    if (result.session.role === role) {
      setSession({ token: result.token, view: result.session });
      setEnded(false);
    }
    return result;
  }, [api, store, countyId, role]);

  const signOut = useCallback(async () => {
    const current = session;
    clearSession(store, countyId, role);
    setSession(null);
    if (current !== null) {
      try {
        await api.logout(countyId, current.token);
      } catch {
        // already expired or unreachable: the token is gone from this tab either way
      }
    }
  }, [api, store, countyId, role, session]);

  const expire = useCallback(() => {
    clearSession(store, countyId, role);
    setSession(null);
    setEnded(true);
  }, [store, countyId, role]);

  return { session, checking, ended, signIn, signOut, expire };
}
