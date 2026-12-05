import { useCallback } from 'react';
import { SetupWizard } from '../features/initial-setup/SetupWizard';
import { AuthCoordinationBlocked, AuthUnavailable, AuthWait, LoginForm } from '../features/auth/AuthScreen';
import { useAuthentication } from '../features/auth/useAuthentication';
import { Workspace } from '../features/workspace/Workspace';

export function App() {
  const { state, suspended, check, signIn, signOut, runProtected } = useAuthentication();
  const continueToLogin = useCallback(() => void check('session'), [check]);
  if (state.phase === 'authorized') {
    return <Workspace key={state.workspace.revision} workspace={state.workspace} feedback={state.feedback}
      suspended={suspended} onLogout={() => void signOut()} runProtected={runProtected} />;
  }
  return (
    <div className="shell">
      <header className="product">
        <svg className="product-mark" viewBox="0 0 32 32" aria-hidden="true">
          <path fill="#2588ed" d="M16 1 23 5v8l-7 4-7-4V5Z" />
          <path fill="#69acf4" d="m4 9 12 7v14L4 23Z" />
          <path fill="#337cd7" d="m4 9 12-7v14Z" />
          <path fill="#1d6dd5" d="m16 16 12-7v14l-12 7Z" />
          <path fill="#164b9d" d="m16 16 7-4v8l-7 4Z" />
        </svg>
        <span>CRM_Core_V2</span>
      </header>
      {state.phase === 'checking' && <AuthWait outcome={
        state.check === 'login' || state.check === 'logout' ? state.check : undefined
      } />}
      {state.phase === 'coordination' && <AuthCoordinationBlocked issue={state.issue}
        onRetry={() => void check('installation')} />}
      {state.phase === 'unavailable' && <AuthUnavailable onRetry={() => void check(state.check)} />}
      {state.phase === 'setup' && <SetupWizard onContinue={continueToLogin} />}
      {state.phase === 'login' && <LoginForm pending={Boolean(state.pending)} feedback={state.feedback} signIn={signIn} />}
    </div>
  );
}
