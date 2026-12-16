import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { getStatus } from '../initial-setup/setup-api';
import { getSession, login, logout } from './auth-api';
import type { AuthError, AuthResult, Credentials, Session } from './auth-api';
import { changeSession, readSessionGeneration, SessionCoordinationError } from './session-coordination';

type Check = 'installation' | 'session' | 'expired' | 'login' | 'logout';
export type LoginFeedback = { code: AuthError | 'login_unconfirmed' | 'logout_unconfirmed'; retryAt?: number };
export type WorkspaceSession = { session: Session; generation: string; revision: number; controller: AbortController };
export type ProtectedResult<T> = { value: T } | { sessionRequired: true } | { localValue: T };
export type RunProtected = <T>(workspace: WorkspaceSession, signal: AbortSignal,
  exchange: (signal: AbortSignal) => Promise<ProtectedResult<T>>, publish: (value: T) => void,
  onRecoveredVerificationError?: () => void) => Promise<void>;

type State =
  | { phase: 'checking' | 'unavailable'; check: Check }
  | { phase: 'coordination'; issue: 'pending' | 'unavailable' }
  | { phase: 'setup' }
  | { phase: 'login'; generation: string; pending?: true; feedback?: LoginFeedback }
  | { phase: 'authorized'; workspace: WorkspaceSession; feedback?: string };

function sameSession(previous: Session, current: Session): boolean {
  return previous.user.id === current.user.id && previous.csrfToken === current.csrfToken &&
    previous.expiresAt === current.expiresAt;
}

function openSessionChannel(): BroadcastChannel | null {
  try {
    return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('crm-auth-session');
  } catch {
    return null;
  }
}

function needsReconciliation<T>(result: AuthResult<T>): boolean {
  return !result.ok && (result.code === 'auth_outcome_unknown' || result.code === 'unverified_response');
}

export function useAuthentication() {
  const [state, setState] = useState<State>({ phase: 'checking', check: 'installation' });
  const [suspended, setSuspended] = useState(false);
  const active = useRef<AbortController | null>(null);
  const currentWorkspace = useRef<WorkspaceSession | null>(null);
  const visibilityCheck = useRef<AbortController | null>(null);
  const revision = useRef(0);
  const sessionEvents = useRef<BroadcastChannel | null>(null);
  const installationCompleted = useRef(false);

  const closeWorkspace = useCallback(() => {
    currentWorkspace.current?.controller.abort();
    currentWorkspace.current = null;
  }, []);

  const publishSession = useCallback((generation: string, session: AuthResult<Session>, options: {
    feedback?: LoginFeedback; workspaceFeedback?: string; check?: Check;
  } = {}) => {
    closeWorkspace();
    flushSync(() => {
      setSuspended(false);
      if (session.ok) {
        const workspace = { session: session.value, generation,
          revision: ++revision.current, controller: new AbortController() };
        currentWorkspace.current = workspace;
        setState({ phase: 'authorized', workspace, feedback: options.workspaceFeedback });
      } else if (session.code === 'session_required') {
        setState({ phase: 'login', generation, feedback: options.feedback });
      } else {
        setState({ phase: 'unavailable', check: options.check ?? 'session' });
      }
    });
  }, [closeWorkspace]);

  const coordinationFailed = useCallback((error: unknown) => {
    closeWorkspace();
    setState({ phase: 'coordination', issue: error instanceof SessionCoordinationError ? error.kind : 'unavailable' });
  }, [closeWorkspace]);

  const start = useCallback(() => {
    closeWorkspace();
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    return controller;
  }, [closeWorkspace]);

  const check = useCallback(async (reason: Check) => {
    const controller = start();
    setState({ phase: 'checking', check: reason });
    try {
      if (reason === 'installation') {
        installationCompleted.current = false;
        const setup = await getStatus(controller.signal);
        if (controller.signal.aborted) return;
        if (!setup.ok || !setup.value.completed) {
          setState(setup.ok ? { phase: 'setup' } : { phase: 'unavailable', check: reason });
          return;
        }
      }
      installationCompleted.current = true;
      await readSessionGeneration(controller.signal, async generation => {
        const result = await getSession(controller.signal);
        if (controller.signal.aborted) return;
        publishSession(generation, result, {
          check: reason, feedback: reason === 'expired' ? { code: 'session_required' } : undefined,
        });
      });
    } catch (error) {
      if (!controller.signal.aborted) coordinationFailed(error);
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, [coordinationFailed, publishSession, start]);

  const runProtected: RunProtected = useCallback(async (workspace, signal, exchange, publish, onRecoveredVerificationError) => {
    const scope = workspace.controller.signal;
    if (signal.aborted || scope.aborted || currentWorkspace.current !== workspace) return;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    scope.addEventListener('abort', cancel, { once: true });
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await readSessionGeneration(controller.signal, async generation => {
        const sameGeneration = workspace.generation === generation;
        const result = sameGeneration ? await exchange(controller.signal) : undefined;
        if (controller.signal.aborted || currentWorkspace.current !== workspace) return;
        // Local projections only reuse data already accepted in this Workspace generation.
        if (result && 'localValue' in result) {
          flushSync(() => publish(result.localValue));
          return;
        }
        let verified = result && 'sessionRequired' in result
          ? { ok: false, code: 'session_required' } as const
          : await getSession(controller.signal);
        if (controller.signal.aborted || currentWorkspace.current !== workspace) return;
        if (onRecoveredVerificationError && sameGeneration && !verified.ok &&
            (verified.code === 'auth_unavailable' || verified.code === 'unverified_response')) {
          // Recheck only the session. The failed operation remains unaccepted.
          verified = await getSession(controller.signal);
          if (controller.signal.aborted || currentWorkspace.current !== workspace) return;
          if (verified.ok && sameSession(workspace.session, verified.value)) {
            flushSync(onRecoveredVerificationError);
            return;
          }
        }
        if (!sameGeneration || !verified.ok || !sameSession(workspace.session, verified.value)) {
          publishSession(generation, verified, { feedback: { code: 'session_required' } });
        } else if (result && 'value' in result) {
          // React must commit while cookie-changing commands are still excluded.
          flushSync(() => publish(result.value));
        }
      });
    } catch (error) {
      if (!controller.signal.aborted && currentWorkspace.current === workspace) coordinationFailed(error);
    } finally {
      scope.removeEventListener('abort', cancel);
      signal.removeEventListener('abort', cancel);
    }
  }, [coordinationFailed, publishSession]);

  useEffect(() => {
    const channel = openSessionChannel();
    sessionEvents.current = channel;
    let pageIsActive = true;
    const onChanged = (event: MessageEvent) => {
      if (event.data === 'changed' && pageIsActive && installationCompleted.current && !active.current) {
        void check('expired');
      }
    };
    const onVisible = () => {
      if (!pageIsActive || !installationCompleted.current) return;
      visibilityCheck.current?.abort();
      const workspace = currentWorkspace.current;
      if (document.visibilityState !== 'visible') {
        if (workspace) flushSync(() => setSuspended(true));
        return;
      }
      if (!workspace) {
        if (!active.current) void check('session');
        return;
      }
      const controller = new AbortController();
      visibilityCheck.current = controller;
      flushSync(() => setSuspended(true));
      void runProtected(workspace, controller.signal, async () => ({ value: undefined }), () => setSuspended(false));
    };
    const cancel = () => {
      visibilityCheck.current?.abort();
      closeWorkspace();
      const previous = active.current;
      active.current = null;
      previous?.abort();
    };
    const pagehide = () => {
      pageIsActive = false;
      cancel();
      flushSync(() => setState({ phase: 'checking', check: 'installation' }));
    };
    const pageshow = (event: PageTransitionEvent) => {
      pageIsActive = true;
      if (event.persisted) void check('installation');
    };
    channel?.addEventListener('message', onChanged);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('pageshow', pageshow);
    void check('installation');
    return () => {
      cancel();
      sessionEvents.current = null;
      channel?.close();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pagehide', pagehide);
      window.removeEventListener('pageshow', pageshow);
    };
  }, [check, closeWorkspace, runProtected]);

  useEffect(() => {
    if (state.phase !== 'authorized') return;
    const remaining = Date.parse(state.workspace.session.expiresAt) - Date.now();
    if (remaining > 2_147_483_647) return;
    const timer = setTimeout(() => { if (!active.current) void check('expired'); }, Math.max(remaining, 0));
    return () => clearTimeout(timer);
  }, [state, check]);

  const notify = () => {
    try { sessionEvents.current?.postMessage('changed'); } catch { /* Notification is optional. */ }
  };
  const reconcile = <T,>(kind: 'login' | 'logout', result: AuthResult<T>) => {
    if (needsReconciliation(result)) setState({ phase: 'checking', check: kind });
  };

  async function signIn(credentials: Credentials) {
    if (state.phase !== 'login' || active.current) return;
    const controller = start();
    const signal = controller.signal;
    setState({ phase: 'login', generation: state.generation, pending: true });
    let setupRequired = false;
    try {
      await changeSession(signal, {
        before: async generation => {
          if (generation === state.generation) return true;
          const session = await getSession(signal);
          if (!signal.aborted) publishSession(generation, session);
          return false;
        },
        onPending: notify,
        exchange: onFinalHeaders => login(credentials, signal, onFinalHeaders),
        onReconcile: result => reconcile('login', result),
        publish: (generation, result, session) => {
          setupRequired = !result.ok && result.code === 'setup_required';
          if (setupRequired) return;
          if (!result.ok && result.code === 'auth_unavailable' && !session.ok) {
            flushSync(() => setState({ phase: 'unavailable', check: 'session' }));
            return;
          }
          const feedback = result.ok || result.code === 'auth_outcome_unknown' || result.code === 'unverified_response'
            ? { code: 'login_unconfirmed' } as const : result;
          publishSession(generation, session, { feedback });
        },
      });
    } catch (error) {
      if (!signal.aborted) coordinationFailed(error);
    } finally {
      if (active.current === controller) active.current = null;
    }
    if (setupRequired && !signal.aborted) await check('installation');
  }

  async function signOut() {
    if (state.phase !== 'authorized' || active.current || currentWorkspace.current !== state.workspace) return;
    const { workspace } = state;
    const controller = start();
    const signal = controller.signal;
    setState({ phase: 'checking', check: 'session' });
    try {
      await changeSession(signal, {
        before: async generation => {
          const session = await getSession(signal);
          if (signal.aborted) return false;
          if (generation === workspace.generation && session.ok && sameSession(workspace.session, session.value)) return true;
          publishSession(generation, session, { feedback: { code: 'session_required' } });
          return false;
        },
        onPending: notify,
        exchange: onFinalHeaders => logout(workspace.session.csrfToken, signal, onFinalHeaders),
        onReconcile: result => reconcile('logout', result),
        publish: (generation, result, session) => {
          const unconfirmed = needsReconciliation(result);
          publishSession(generation, session, {
            feedback: result.ok ? undefined : { code: unconfirmed ? 'logout_unconfirmed' : 'session_required' },
            workspaceFeedback: result.ok || unconfirmed
              ? 'Не удалось подтвердить выход. Сессия по-прежнему действует.'
              : 'Не удалось выполнить запрос. Обновите страницу и повторите попытку.',
          });
        },
      });
    } catch (error) {
      if (!signal.aborted) coordinationFailed(error);
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  return { state, suspended, check, signIn, signOut, runProtected };
}
