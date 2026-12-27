import { useCallback, useEffect, useId, useRef, useState } from "react";
import { errorMessage, request, update } from "../api";
import type { FindingState, LearnedPreference, MemoryFinding, RepositorySettings } from "../api";
import { locationSearch } from "../location";

interface MemoryResponse {
  preferences: LearnedPreference[];
  findings: MemoryFinding[];
}

interface RepoDataCounts {
  reviews: number;
  states: number;
  preferences: number;
  feedback: number;
  knowledge: number;
  overviews: number;
}

const stateLabels = {
  open: "Open",
  addressed: "Addressed",
  dismissed: "Dismissed",
  outdated: "Outdated",
} satisfies Record<FindingState, string>;

/** The finding list shows the most recent states only; the worker keeps up to 200. */
const FINDING_LIMIT = 20;

export function MemoryPanel({ repository }: { repository: RepositorySettings }) {
  const [preferences, setPreferences] = useState<LearnedPreference[]>();
  const [findings, setFindings] = useState<MemoryFinding[]>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState("");
  const [days, setDays] = useState("");
  const [savedDays, setSavedDays] = useState<number>();
  const headingId = useId();
  const statementRef = useRef<HTMLInputElement>(null);

  const loadMemory = useCallback(async (signal?: AbortSignal) => {
    const params = new URLSearchParams({ owner: repository.owner, repo: repository.repo });
    const memory = await request<MemoryResponse>(`/api/memory?${params}`, { signal });
    if (signal?.aborted) return;
    setPreferences(memory.preferences);
    setFindings(memory.findings);
  }, [repository.owner, repository.repo]);

  const loadRetention = useCallback(async (signal?: AbortSignal) => {
    const retention = await request<{ days: number }>("/api/retention", { signal });
    if (signal?.aborted) return;
    setDays(String(retention.days));
    setSavedDays(retention.days);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // One failing section must not blank the other, so each request reports its own error.
    loadMemory(controller.signal).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(reason));
    });
    loadRetention(controller.signal).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(reason));
    });
    return () => controller.abort();
  }, [loadMemory, loadRetention]);

  async function saveStatement(key: string) {
    const statement = draft.trim();
    if (!statement) {
      setError("Write a statement before saving.");
      return;
    }
    setBusy(key);
    setError("");
    setNotice("");
    try {
      const saved = await update<LearnedPreference>("/api/memory", { owner: repository.owner, repo: repository.repo, key, statement }, "PATCH");
      setPreferences((rows) => rows?.map((row) => row.key === key ? saved : row));
      setEditing(undefined);
      setDraft("");
      setNotice("Preference saved.");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy("");
    }
  }

  async function deleteStatement(key: string) {
    setBusy(key);
    setError("");
    setNotice("");
    try {
      await update("/api/memory", { owner: repository.owner, repo: repository.repo, key }, "DELETE");
      setPreferences((rows) => rows?.filter((row) => row.key !== key));
      if (editing === key) {
        setEditing(undefined);
        setDraft("");
      }
      setNotice("Preference deleted.");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy("");
    }
  }

  async function saveRetention() {
    if (savedDays === undefined) return;
    const raw = days.trim();
    if (!raw) {
      setDays(String(savedDays));
      return;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0) {
      setError("Use a whole number of days. 0 keeps review history forever.");
      setDays(String(savedDays));
      return;
    }
    if (parsed === savedDays) return;
    setError("");
    setNotice("");
    try {
      const saved = await update<{ days: number }>("/api/retention", { days: parsed }, "PATCH");
      setDays(String(saved.days));
      setSavedDays(saved.days);
      setNotice(saved.days === 0 ? "Review history now kept forever." : `Review history now kept for ${saved.days} days.`);
    } catch (reason) {
      setDays(String(savedDays));
      setError(errorMessage(reason));
    }
  }

  async function deleteRepositoryData() {
    const name = `${repository.owner}/${repository.repo}`;
    if (!window.confirm(`Delete all stored data for ${name}? This removes its reviews, finding states, preferences and knowledge. This cannot be undone.`)) return;
    setError("");
    setNotice("");
    setBusy("repo-data");
    try {
      const counts = await update<RepoDataCounts>("/api/repo-data", { owner: repository.owner, repo: repository.repo }, "DELETE");
      setNotice(`Deleted ${counts.reviews} reviews, ${counts.states} finding states, ${counts.preferences} preferences, ${counts.feedback} feedback entries, ${counts.knowledge} knowledge entries and ${counts.overviews} overviews.`);
      await loadMemory();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy("");
    }
  }

  useEffect(() => {
    if (editing) statementRef.current?.focus();
  }, [editing]);

  const recentFindings = findings?.slice(0, FINDING_LIMIT);

  return (
    <div className="memory-panel">
      {error && <p className="message error-message" role="alert">{error}</p>}
      {notice && <p className="message success-message" role="status">{notice}</p>}
      <p><a className="button" href={locationSearch({ page: "flowcheck", tab: "flows", repo: `${repository.owner}/${repository.repo}` })}>Flowcheck Flows</a></p>

      <section className="memory-block" aria-labelledby={`${headingId}-preferences`}>
        <h4 id={`${headingId}-preferences`}>Learned preferences</h4>
        {preferences === undefined ? (
          <p className="subtle" role={error ? undefined : "status"}>{error ? "Preferences are unavailable." : "Loading memory…"}</p>
        ) : preferences.length === 0 ? (
          <p className="subtle">No preferences learned yet.</p>
        ) : (
          <ul className="memory-list">
            {preferences.map((preference) => (
              <li className="memory-row" key={preference.key}>
                {editing === preference.key ? (
                  <div className="memory-edit">
                    <input
                      aria-label={`Statement for ${preference.key}`}
                      value={draft}
                      ref={statementRef}
                      onChange={(event) => setDraft(event.target.value)}
                    />
                    <button className="button primary" type="button" disabled={busy === preference.key} onClick={() => void saveStatement(preference.key)}>Save</button>
                    <button className="button" type="button" onClick={() => { setEditing(undefined); setDraft(""); }}>Cancel</button>
                  </div>
                ) : (
                  <>
                    <span className="memory-statement">{preference.statement}</span>
                    <span className="memory-evidence">evidence ×{preference.evidence}</span>
                    <span className="memory-row-actions">
                      <button className="button" type="button" disabled={busy === preference.key} onClick={() => { setEditing(preference.key); setDraft(preference.statement); }}>Edit</button>
                      <button className="button" type="button" disabled={busy === preference.key} onClick={() => void deleteStatement(preference.key)}>Delete</button>
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="memory-block" aria-labelledby={`${headingId}-findings`}>
        <h4 id={`${headingId}-findings`}>Recent finding states</h4>
        {recentFindings === undefined ? (
          <p className="subtle" role={error ? undefined : "status"}>{error ? "Finding states are unavailable." : "Loading memory…"}</p>
        ) : recentFindings.length === 0 ? (
          <p className="subtle">No findings recorded yet. States appear after the next review.</p>
        ) : (
          <ul className="memory-list">
            {recentFindings.map((finding) => (
              <li className="memory-row memory-finding" key={`${finding.url}:${finding.observedAt}`}>
                <span className="memory-finding-main">
                  <code className="memory-finding-path">{finding.path}</code>
                  <span className="memory-finding-title">{finding.title}</span>
                </span>
                <span className="memory-state" data-state={finding.state}>{stateLabels[finding.state]}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="memory-block" aria-labelledby={`${headingId}-retention`}>
        <h4 id={`${headingId}-retention`}>Retention and data</h4>
        <label className="memory-retention">Keep review history for N days
          <input
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            value={days}
            disabled={savedDays === undefined}
            onChange={(event) => setDays(event.target.value)}
            onBlur={() => void saveRetention()}
          />
        </label>
        <p className="memory-hint">Use 0 to keep review history forever.</p>
        <button className="button memory-danger" type="button" disabled={busy === "repo-data"} onClick={() => void deleteRepositoryData()}>
          Delete this repository's data
        </button>
      </section>
    </div>
  );
}
