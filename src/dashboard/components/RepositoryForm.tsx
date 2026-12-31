import { useId, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { errorMessage, update } from "../api";
import type { Provider, PublicationMode, RepositorySettings } from "../api";
import { ReviewSettingsFields, draftFromSettings, settingsFromDraft } from "./ReviewSettingsFields";
import type { ReviewSettingsDraft } from "./ReviewSettingsFields";

const publicationModes = {
  preview: { label: "Preview", description: "findings wait for you to publish them to GitHub" },
  automatic: { label: "Automatic", description: "eligible findings are posted to GitHub automatically" },
} satisfies Record<PublicationMode, { label: string; description: string }>;


export function RepositoryForm({ repository, providers, defaultMode, onSaved, children }: { repository: RepositorySettings; providers: Provider[]; defaultMode?: PublicationMode; onSaved: () => void; children: ReactNode }) {
  const [provider, setProvider] = useState(repository.provider ?? "");
  const [mode, setMode] = useState<RepositorySettings["mode"]>(repository.mode);
  const [savedMode, setSavedMode] = useState(repository.mode);
  const [review, setReview] = useState<ReviewSettingsDraft>(() => draftFromSettings(repository.review));
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const idPrefix = useId();
  const publicationHint = `${idPrefix}-publication`;
  const effectiveMode = mode ?? defaultMode;
  const publicationDescription = effectiveMode && publicationModes[effectiveMode].description;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { settings, error } = settingsFromDraft(review);
    if (error) {
      setFailed(true);
      setMessage(error);
      return;
    }
    setSaving(true);
    setMessage("");
    try {
      await update("/api/settings", {
        owner: repository.owner,
        repo: repository.repo,
        provider: provider || null,
        mode: mode || null,
        review: settings ?? null,
      }, "PATCH");
      setSavedMode(mode);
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

  async function useOrganizationReview() {
    setSaving(true);
    setMessage("");
    try {
      await update("/api/settings", { owner: repository.owner, repo: repository.repo, review: null }, "PATCH");
      setReview(draftFromSettings(undefined));
      setFailed(false);
      setMessage("Review settings now come from the organization defaults.");
      onSaved();
    } catch (reason) {
      setFailed(true);
      setMessage(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="repo-settings" onSubmit={(event) => void save(event)} aria-busy={saving}>
      <label>Model provider
        <select value={provider} disabled={saving} onChange={(event) => setProvider(event.target.value)}>
          <option value="">Worker default</option>
          {providers.map((item) => <option key={item.id} value={item.id} disabled={!item.available}>{item.label}{item.available ? "" : " (unavailable)"}</option>)}
        </select>
      </label>
      <div className="publication-field">
        <label>Publication mode
          <select aria-describedby={publicationHint} value={mode ?? ""} disabled={saving} onChange={(event) => {
            setMode(event.target.value ? event.target.value as PublicationMode : undefined);
            setMessage("");
          }}>
            <option value="">Worker default{defaultMode ? ` · ${publicationModes[defaultMode].label}` : ""}</option>
            <option value="preview">{publicationModes.preview.label}</option>
            <option value="automatic">{publicationModes.automatic.label}</option>
          </select>
        </label>
        <p className="publication-hint" id={publicationHint} aria-live="polite">
          {publicationDescription && `${mode !== savedMode ? "After saving, " + publicationDescription : publicationDescription[0].toUpperCase() + publicationDescription.slice(1)}.`}
        </p>
      </div>
      <p className="publication-hint">Flowcheck is set up on the <a href={`?page=flowcheck&tab=environments&repo=${encodeURIComponent(`${repository.owner}/${repository.repo}`)}`}>Flowcheck page</a>.</p>
      <ReviewSettingsFields idPrefix={idPrefix} draft={review} onChange={setReview} inheritLabel="Organization default" disabled={saving} />
      <div className="repository-actions">
        <button className="button primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
        <button className="button secondary" type="button" disabled={saving} onClick={() => void useOrganizationReview()}>Use organization review defaults</button>
        {children}
      </div>
      {message && <p className={failed ? "message error-message" : "message success-message"} role={failed ? "alert" : "status"}>{message}</p>}
    </form>
  );
}
