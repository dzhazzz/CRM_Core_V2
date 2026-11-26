import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { getStatus } from '../initial-setup/setup-api';
import { getSession, login, logout } from './auth-api';
import type { AuthError, Credentials, Session } from './auth-api';

type Check = 'installation' | 'session' | 'login' | 'logout' | 'expired' | 'logout_rejected';
export type LoginFeedback = { code: AuthError | 'login_unconfirmed' | 'logout_unconfirmed'; retryAt?: number };
type State =
  | { phase: 'checking' | 'unavailable'; check: Check }
  | { phase: 'setup' }
  | { phase: 'login'; pending?: true; feedback?: LoginFeedback }
  | { phase: 'authorized'; session: Session; feedback?: string };

export function useAuthentication() {
  const [state, setState] = useState<State>({ phase: 'checking', check: 'installation' });
  const active = useRef<AbortController | null>(null);

  const start = useCallback(() => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    return controller;
  }, []);

  const check = useCallback(async (reason: Check, controller = start()) => {
    setState({ phase: 'checking', check: reason });
    if (reason === 'installation') {
      const setup = await getStatus(controller.signal);
      if (active.current !== controller) return;
      if (!setup.ok || !setup.value.completed) {
        active.current = null;
        setState(setup.ok ? { phase: 'setup' } : { phase: 'unavailable', check: reason });
        return;
      }
    }
    const result = await getSession(controller.signal);
    if (active.current !== controller) return;
    active.current = null;
    if (result.ok) {
      const feedback = reason === 'logout' ? 'Не удалось подтвердить выход. Сессия по-прежнему действует.'
        : reason === 'logout_rejected' ? 'Не удалось выполнить запрос. Обновите страницу и повторите попытку.' : undefined;
      setState({ phase: 'authorized', session: result.value, feedback });
    } else if (result.code === 'session_required') {
      const code = reason === 'login' ? 'login_unconfirmed' : reason === 'logout' ? 'logout_unconfirmed'
        : reason === 'expired' || reason === 'logout_rejected' ? 'session_required' : undefined;
      setState({ phase: 'login', feedback: code ? { code } : undefined });
    } else {
      setState({ phase: 'unavailable', check: reason });
    }
  }, [start]);

  useEffect(() => {
    const cancel = () => {
      const previous = active.current;
      active.current = null;
      previous?.abort();
    };
    const pagehide = () => {
      cancel();
      flushSync(() => setState({ phase: 'checking', check: 'installation' }));
    };
    const pageshow = (event: PageTransitionEvent) => {
      if (event.persisted) void check('installation');
    };
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('pageshow', pageshow);
    void check('installation');
    return () => {
      cancel();
      window.removeEventListener('pagehide', pagehide);
      window.removeEventListener('pageshow', pageshow);
    };
  }, [check]);

  useEffect(() => {
    if (state.phase !== 'authorized') return;
    const remaining = Date.parse(state.session.expiresAt) - Date.now();
    if (remaining <= 0) {
      if (!active.current) void check('expired');
      return;
    }
    if (remaining > 2_147_483_647) return;
    const timer = setTimeout(() => { if (!active.current) void check('expired'); }, remaining);
    return () => clearTimeout(timer);
  }, [state, check]);

  async function signIn(credentials: Credentials) {
    if (state.phase !== 'login' || active.current) return;
    const controller = start();
    setState({ phase: 'login', pending: true });
    const result = await login(credentials, controller.signal);
    if (active.current !== controller) return;
    if (!result.ok) {
      if (result.code === 'auth_outcome_unknown' || result.code === 'unverified_response') {
        return check('login', controller);
      }
      if (result.code === 'setup_required') return check('installation', controller);
    }
    active.current = null;
    if (result.ok) setState({ phase: 'authorized', session: result.value });
    else if (result.code === 'auth_unavailable') setState({ phase: 'unavailable', check: 'session' });
    else setState({ phase: 'login', feedback: result });
  }

  async function signOut() {
    if (state.phase !== 'authorized' || active.current) return;
    const controller = start();
    setState({ phase: 'checking', check: 'session' });
    const result = await logout(state.session.csrfToken, controller.signal);
    if (active.current !== controller) return;
    if (result.ok || result.code === 'session_required') {
      active.current = null;
      setState({ phase: 'login', feedback: result.ok ? undefined : { code: 'session_required' } });
    } else {
      await check(result.code === 'auth_outcome_unknown' || result.code === 'unverified_response'
        ? 'logout' : 'logout_rejected', controller);
    }
  }

  return { state, check, signIn, signOut };
}
