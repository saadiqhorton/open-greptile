import { useEffect, useState } from "react";
import { errorMessage, request } from "../api";
import type { Settings, Worker } from "../api";
import { ApiKeys } from "./ApiKeys";
import { FlowcheckConfiguration } from "./FlowcheckConfiguration";
import { PolicyTester } from "./PolicyTester";
import { RepositorySection } from "./RepositorySection";
import { OrganizationReviewDefaults } from "./ReviewSettingsFields";

export function WorkerSettings({ worker, refresh, flowcheckHidden = false, onOpenFlowcheck }: { worker?: Worker; refresh: () => Promise<void>; flowcheckHidden?: boolean; onOpenFlowcheck: () => void }) {
  const [settings, setSettings] = useState<Settings>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    request<Settings>("/api/settings", { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setSettings(value);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, []);

  const connection = !worker ? "Connecting" : worker.coordinatorUnavailable ? "Convex unavailable" : worker.active ? "Online" : "Offline";

  return (
    <div className="settings-layout">
      <nav className="settings-jump" aria-label="Settings sections">
        <span className="settings-jump-group">Organization</span>
        <a href="#settings-worker">Worker</a>
        <a href="#settings-api-keys">API keys</a>
        <a href="#settings-repositories">Repository settings</a>
        <span className="settings-jump-group">Products</span>
        <a href="#settings-flowcheck">Flowcheck</a>
        <a href="#settings-rule-tester">Rule tester</a>
      </nav>
      <section className="card settings-section worker-overview" id="settings-worker">
        <header className="worker-overview-header">
          <h2>Worker</h2>
          <a className="button secondary" href="#settings-rule-tester">Go to rule tester</a>
        </header>
        <dl className="settings-pairs worker-overview-values">
          <div><dt>Connection</dt><dd className="worker-overview-connection"><span className="worker-indicator" data-online={worker?.active === true} aria-hidden="true" />{connection}</dd></div>
          <div><dt>Default provider</dt><dd>{settings?.providers.find((provider) => provider.id === worker?.provider)?.label ?? worker?.provider ?? "—"}</dd></div>
          <div><dt>Default publication</dt><dd>{worker ? worker.mode === "automatic" ? "Automatic" : "Preview" : "—"}</dd></div>
        </dl>
      </section>
      <div id="settings-api-keys"><ApiKeys /></div>
      {flowcheckHidden && (
        <section className="card settings-section" id="settings-flowcheck">
          <h2>Flowcheck is off</h2>
          <p className="subtle">Flowcheck is turned off for all repositories, so it is not in the navigation. Turn it on in the Flowcheck configuration.</p>
          <a className="button secondary" href="/?page=flowcheck&tab=configuration" onClick={(event) => { event.preventDefault(); onOpenFlowcheck(); }}>Open Flowcheck configuration</a>
        </section>
      )}
      {!flowcheckHidden && (
        <div className="settings-flowcheck" id="settings-flowcheck">
          {settings ? <FlowcheckConfiguration repositories={settings.repositories} /> : <p className="subtle" role="status">Loading settings…</p>}
          <p className="subtle">These are the defaults for every repository. Environments and flows are managed per repository on the Flowcheck page.</p>
          <a className="button secondary" href="/?page=flowcheck&tab=configuration" onClick={(event) => { event.preventDefault(); onOpenFlowcheck(); }}>Open one repository's Flowcheck settings</a>
        </div>
      )}
      <section className="repository-settings" id="settings-repositories">
        <h2>Repository settings</h2>
        <p className="subtle">Repositories use the worker defaults until you override them.</p>
        {error && <p className="message error-message" role="alert">{error}</p>}
        {!settings && !error && <p className="subtle" role="status">Loading settings…</p>}
        {settings?.repositories.length === 0 && <p className="card settings-section subtle">No repositories are available yet.</p>}
        {settings && <OrganizationReviewDefaults value={settings.organizationReview} onSaved={() => void refresh()} />}
        {settings && settings.repositories.length > 0 && (
          <div className="repository-grid">
            {settings.repositories.map((repository) => (
              <RepositorySection key={`${repository.owner}/${repository.repo}`} repository={repository} providers={settings.providers} defaultMode={worker?.mode} onSaved={() => void refresh()} />
            ))}
          </div>
        )}
      </section>
      <section className="card settings-section" id="settings-rule-tester">
        <h2>Rule tester</h2>
        <p className="subtle">See which rules, minimum severity and comment settings apply to a sample diff, and exactly what would be posted.</p>
        {settings && <PolicyTester repositories={settings.repositories} />}
      </section>
    </div>
  );
}
