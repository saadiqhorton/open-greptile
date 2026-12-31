import { useEffect, useId, useState } from "react";
import type { FormEvent } from "react";
import type { ApiKeyRecord, ApiKeyRole } from "../../worker/api-v1/keys";
import { createApiKey, errorMessage, listApiKeys, revokeApiKey } from "../api";
import type { ApiKeyExpiry, CreatedApiKey } from "../api";
import { dateFormat } from "../format";

const expiryOptions = [
  { value: "", label: "No expiry" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "365 days" },
] as const;

type ExpiryValue = (typeof expiryOptions)[number]["value"];

const roleOptions: ReadonlyArray<{ value: ApiKeyRole; label: string; summary: string }> = [
  { value: "ADMIN", label: "Admin", summary: "Can create reviews, manage custom rules and change review settings." },
  { value: "MEMBER", label: "Member", summary: "Can create reviews and manage custom rules, but cannot change review settings." },
  { value: "VIEWER", label: "Viewer", summary: "Can only read. Requests that would change anything are refused." },
];

function keyStatus(key: ApiKeyRecord, now: number): { label: string; tone: "success" | "neutral" | "error" } {
  if (key.revokedAt !== null) return { label: "Revoked", tone: "error" };
  if (key.expiresAt !== null && key.expiresAt <= now) return { label: "Expired", tone: "neutral" };
  return { label: "Active", tone: "success" };
}

export function ApiKeys() {
  const idPrefix = useId();
  const [keys, setKeys] = useState<ApiKeyRecord[]>();
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState<ExpiryValue>("");
  const [role, setRole] = useState<ApiKeyRole>("ADMIN");
  const [created, setCreated] = useState<CreatedApiKey>();
  const [pendingRevoke, setPendingRevoke] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    listApiKeys()
      .then((value) => {
        if (active) setKeys(value);
      })
      .catch((reason: unknown) => {
        if (active) setError(errorMessage(reason));
      });
    return () => {
      active = false;
    };
  }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") {
      setNotice("");
      setError("Enter a name for the key.");
      return;
    }
    void run(async () => {
      setCreated(await createApiKey(trimmed, expiry === "" ? null : (Number(expiry) as Exclude<ApiKeyExpiry, null>), role));
      setName("");
      setExpiry("");
      setKeys(await listApiKeys());
    });
  }

  function revoke(key: ApiKeyRecord) {
    void run(async () => {
      await revokeApiKey(key.id);
      setPendingRevoke(undefined);
      setNotice(`Revoked ${key.name}.`);
      setKeys(await listApiKeys());
    });
  }

  async function copy(secret: string) {
    try {
      await navigator.clipboard.writeText(secret);
      setError("");
      setNotice("Secret copied.");
    } catch {
      setNotice("");
      setError("The secret could not be copied. Select it and copy it by hand.");
    }
  }

  const now = Date.now();

  return (
    <section className="card settings-section" id="settings-api-keys" aria-labelledby={`${idPrefix}-heading`}>
      <h2 id={`${idPrefix}-heading`}>API keys</h2>
      <p className="subtle">
        Keys authenticate requests to the v1 API. Each key's role decides what it may change. Send one as <code>Authorization: Bearer &lt;key&gt;</code>. The secret is shown once, so copy it before you leave this page.
      </p>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {notice && <p className="message success-message" role="status">{notice}</p>}
      {created && (
        <section className="message warning-message" aria-labelledby={`${idPrefix}-secret`}>
          <h3 id={`${idPrefix}-secret`}>New API key</h3>
          <p>
            <strong>Copy this secret now.</strong> It is shown only once and cannot be retrieved later. If you lose it, revoke the key and create another.
          </p>
          <code className="code-block">{created.secret}</code>
          <div className="repository-actions">
            <button className="button secondary" type="button" onClick={() => void copy(created.secret)}>Copy secret</button>
            <button className="button secondary" type="button" onClick={() => setCreated(undefined)}>Done, I have copied it</button>
          </div>
        </section>
      )}
      <form className="repo-settings" onSubmit={create} aria-busy={busy}>
        <h3>Create a key</h3>
        <label>
          Key name
          <input value={name} onChange={(event) => setName(event.target.value)} disabled={busy} autoComplete="off" spellCheck={false} placeholder="CI reviews" />
        </label>
        <label>
          Expiry
          <select value={expiry} onChange={(event) => setExpiry(event.target.value as ExpiryValue)} disabled={busy}>
            {expiryOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <label>
          Role
          <select value={role} onChange={(event) => setRole(event.target.value as ApiKeyRole)} disabled={busy}>
            {roleOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <p className="subtle">{roleOptions.find((option) => option.value === role)?.summary}</p>
        <div className="repository-actions">
          <button className="button primary" type="submit" disabled={busy}>Create API key</button>
        </div>
      </form>
      <h3>Keys</h3>
      {keys === undefined && !error && <p className="subtle">Loading API keys…</p>}
      {keys?.length === 0 && <p className="subtle">No API keys yet.</p>}
      {keys && keys.length > 0 && (
        <ul className="memory-list">
          {keys.map((key) => {
            const status = keyStatus(key, now);
            return (
              <li key={key.id}>
                <dl className="settings-pairs">
                  <div><dt>Name</dt><dd>{key.name}</dd></div>
                  <div><dt>Creator</dt><dd>{key.creator}</dd></div>
                  <div><dt>Created</dt><dd>{dateFormat.format(key.createdAt)}</dd></div>
                  <div><dt>Expires</dt><dd>{key.expiresAt === null ? "Never" : dateFormat.format(key.expiresAt)}</dd></div>
                  <div><dt>Status</dt><dd><span className="badge" data-tone={status.tone}>{status.label}</span></dd></div>
                  <div><dt>Role</dt><dd>{roleOptions.find((option) => option.value === key.role)?.label ?? key.role}</dd></div>
                </dl>
                {status.label === "Active" && pendingRevoke !== key.id && (
                  <div className="repository-actions">
                    <button className="button secondary" type="button" aria-label={`Revoke ${key.name}`} disabled={busy} onClick={() => setPendingRevoke(key.id)}>Revoke</button>
                  </div>
                )}
                {status.label === "Active" && pendingRevoke === key.id && (
                  <div className="repository-actions" role="group" aria-label={`Confirm revoking ${key.name}`}>
                    <p className="subtle">Requests with this key stop working at once. This cannot be undone.</p>
                    <button className="button secondary" type="button" disabled={busy} onClick={() => revoke(key)}>Confirm revoke</button>
                    <button className="button secondary" type="button" disabled={busy} onClick={() => setPendingRevoke(undefined)}>Cancel</button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
