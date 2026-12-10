import { useState } from "react";
import type { FormEvent } from "react";
import { errorMessage, update } from "../api";
import type { Provider, RepositorySettings } from "../api";

export function RepositoryForm({ repository, providers, onSaved }: { repository: RepositorySettings; providers: Provider[]; onSaved: () => void }) {
  const [provider, setProvider] = useState(repository.provider ?? "");
  const [mode, setMode] = useState<RepositorySettings["mode"]>(repository.mode);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    try {
      await update("/api/settings", {
        owner: repository.owner,
        repo: repository.repo,
        provider: provider || null,
        mode: mode || null,
      }, "PATCH");
      setFailed(false);
      setMessage("Settings saved.");
      onSaved();
    } catch (reason) {
      setFailed(true);
      setMessage(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="repo-settings" onSubmit={(event) => void save(event)}>
      <h3>{repository.owner}/{repository.repo}</h3>
      <label>Model provider
        <select value={provider} onChange={(event) => setProvider(event.target.value)}>
          <option value="">Worker default</option>
          {providers.map((item) => <option key={item.id} value={item.id} disabled={!item.available}>{item.label}{item.available ? "" : " (unavailable)"}</option>)}
        </select>
      </label>
      <label>Publication mode
        <select value={mode ?? ""} onChange={(event) => setMode(event.target.value ? event.target.value as RepositorySettings["mode"] : undefined)}>
          <option value="">Worker default</option>
          <option value="preview">Preview</option>
          <option value="automatic">Automatic</option>
        </select>
      </label>
      <button className="button primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
      {message && <p className={failed ? "message error-message" : "message success-message"} role={failed ? "alert" : "status"}>{message}</p>}
    </form>
  );
}
