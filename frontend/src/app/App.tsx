import { SetupWizard } from '../features/initial-setup/SetupWizard';

export function App() {
  return (
    <div className="shell">
      <header className="product">CRM_Core_V2</header>
      <main className="setup-panel" aria-labelledby="setup-heading">
        <SetupWizard />
      </main>
    </div>
  );
}
