import { useEffect, useState } from "react";
import { errorMessage, request } from "../api";
import type { Settings, Worker } from "../api";
import { PolicyTester } from "./PolicyTester";
import { RepositorySection } from "./RepositorySection";

export function WorkerSettings({ worker, refresh }: { worker?: Worker; refresh: () => Promise<void> }) {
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

  return (
    <div className="settings-grid">
      <section className="card settings-section">
        <h2>Worker</h2>
        <dl className="settings-pairs">
          <div><dt>Connection</dt><dd>{worker?.active ? "Online" : "Offline"}</dd></div>
          <div><dt>Default provider</dt><dd>{settings?.providers.find((provider) => provider.id === worker?.provider)?.label ?? worker?.provider ?? "—"}</dd></div>
          <div><dt>Default publication</dt><dd>{worker?.mode ?? "—"}</dd></div>
        </dl>
      </section>
      <section className="card settings-section">
        <h2>Repository settings</h2>
        <p className="subtle">Choose how each repository runs and publishes reviews.</p>
        {error && <p className="message error-message" role="alert">{error}</p>}
        {!settings && !error && <p className="subtle" role="status">Loading settings…</p>}
        {settings?.repositories.length === 0 && <p className="subtle">Repositories appear here after their first review job.</p>}
        {settings?.repositories.map((repository) => (
          <RepositorySection key={`${repository.owner}/${repository.repo}`} repository={repository} providers={settings.providers} onSaved={() => void refresh()} />
        ))}
      </section>
      <section className="card settings-section">
        <h2>Rule tester</h2>
        <p className="subtle">See which rules, minimum severity and comment settings apply to a sample diff, and exactly what would be posted.</p>
        {settings && <PolicyTester repositories={settings.repositories} />}
      </section>
    </div>
  );
}
