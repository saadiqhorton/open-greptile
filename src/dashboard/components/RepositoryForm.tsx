import { useId, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { errorMessage, update } from "../api";
import type { FlowcheckOverrides, Provider, PublicationMode, RepositorySettings } from "../api";
import type { NetworkMode } from "../../flowcheck/types";

const publicationModes = {
  preview: { label: "Preview", description: "findings wait for you to publish them to GitHub" },
  automatic: { label: "Automatic", description: "eligible findings are posted to GitHub automatically" },
} satisfies Record<PublicationMode, { label: string; description: string }>;

const networkModes = {
  none: "No network",
  allowlist: "Only the allowed domains",
  open: "Open network",
} satisfies Record<NetworkMode, string>;

/** The Flowcheck fields as the form holds them: plain strings, blank meaning "not set here". */
function flowcheckFields(settings: FlowcheckOverrides | undefined) {
  return {
    enabled: settings?.enabled !== false,
    install: settings?.install ?? "",
    start: settings?.start ?? "",
    readyUrl: settings?.readyUrl ?? "",
    network: (settings?.network ?? "") as NetworkMode | "",
    allowedDomains: (settings?.allowedDomains ?? []).join(", "),
  };
}

/** What the form sends: only the fields set here, or null when nothing is, which clears the saved settings. */
function flowcheckPayload(fields: ReturnType<typeof flowcheckFields>): FlowcheckOverrides | null {
  const domains = fields.allowedDomains.split(/[\s,]+/).map((domain) => domain.trim().toLowerCase()).filter(Boolean);
  const payload: FlowcheckOverrides = {
    ...(fields.enabled ? {} : { enabled: false }),
    ...(fields.install.trim() ? { install: fields.install.trim() } : {}),
    ...(fields.start.trim() ? { start: fields.start.trim() } : {}),
    ...(fields.readyUrl.trim() ? { readyUrl: fields.readyUrl.trim() } : {}),
    ...(fields.network ? { network: fields.network } : {}),
    ...(fields.network === "allowlist" ? { allowedDomains: domains } : {}),
  };
  return Object.keys(payload).length > 0 ? payload : null;
}

export function RepositoryForm({ repository, providers, defaultMode, onSaved, children }: { repository: RepositorySettings; providers: Provider[]; defaultMode?: PublicationMode; onSaved: () => void; children: ReactNode }) {
  const [provider, setProvider] = useState(repository.provider ?? "");
  const [mode, setMode] = useState<RepositorySettings["mode"]>(repository.mode);
  const [flowcheck, setFlowcheck] = useState(() => flowcheckFields(repository.flowcheck));
  const setFlowcheckField = <K extends keyof typeof flowcheck>(key: K, value: (typeof flowcheck)[K]) => {
    setFlowcheck((current) => ({ ...current, [key]: value }));
    setMessage("");
  };
  const flowcheckHint = useId();
  const [savedMode, setSavedMode] = useState(repository.mode);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const publicationHint = useId();
  const effectiveMode = mode ?? defaultMode;
  const publicationDescription = effectiveMode && publicationModes[effectiveMode].description;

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
        flowcheck: flowcheckPayload(flowcheck),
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

  return (
    <form className="repo-settings" onSubmit={(event) => void save(event)}>
      <label>Model provider
        <select value={provider} onChange={(event) => setProvider(event.target.value)}>
          <option value="">Worker default</option>
          {providers.map((item) => <option key={item.id} value={item.id} disabled={!item.available}>{item.label}{item.available ? "" : " (unavailable)"}</option>)}
        </select>
      </label>
      <div className="publication-field">
        <label>Publication mode
          <select aria-describedby={publicationHint} value={mode ?? ""} onChange={(event) => {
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
      <fieldset className="flowcheck-settings" aria-describedby={flowcheckHint}>
        <legend>Flowcheck</legend>
        <p className="publication-hint flowcheck-settings-hint" id={flowcheckHint}>
          Flowcheck starts your app in a sandbox and runs the repository's flows after each review. Settings here win over <code>.greptile/flowcheck.json</code>.
        </p>
        <label className="flowcheck-toggle">
          <input type="checkbox" checked={flowcheck.enabled} onChange={(event) => setFlowcheckField("enabled", event.target.checked)} />
          Run Flowcheck on pull requests
        </label>
        <label>Start command
          <input type="text" value={flowcheck.start} placeholder="npm run dev" disabled={!flowcheck.enabled} onChange={(event) => setFlowcheckField("start", event.target.value)} />
        </label>
        <label>Ready URL
          <input type="url" value={flowcheck.readyUrl} placeholder="http://127.0.0.1:3000" disabled={!flowcheck.enabled} required={flowcheck.enabled && flowcheck.start.trim() !== ""} onChange={(event) => setFlowcheckField("readyUrl", event.target.value)} />
        </label>
        <label>Install command
          <input type="text" value={flowcheck.install} placeholder="npm ci" disabled={!flowcheck.enabled} onChange={(event) => setFlowcheckField("install", event.target.value)} />
        </label>
        <label>Network
          <select value={flowcheck.network} disabled={!flowcheck.enabled} onChange={(event) => setFlowcheckField("network", event.target.value as NetworkMode | "")}>
            <option value="">Repository file, or no network</option>
            {(Object.keys(networkModes) as NetworkMode[]).map((key) => <option key={key} value={key}>{networkModes[key]}</option>)}
          </select>
        </label>
        {flowcheck.network === "allowlist" && (
          <label className="flowcheck-domains">Allowed domains
            <input type="text" value={flowcheck.allowedDomains} placeholder="registry.npmjs.org, api.example.com" disabled={!flowcheck.enabled} onChange={(event) => setFlowcheckField("allowedDomains", event.target.value)} />
          </label>
        )}
      </fieldset>
      <div className="repository-actions">
        <button className="button primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
        {children}
      </div>
      {message && <p className={failed ? "message error-message" : "message success-message"} role={failed ? "alert" : "status"}>{message}</p>}
    </form>
  );
}
