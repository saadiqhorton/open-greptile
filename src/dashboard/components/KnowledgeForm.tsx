import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { errorMessage, request, update } from "../api";
import type { RepositorySettings } from "../api";

export function KnowledgeForm({ repository }: { repository: RepositorySettings }) {
  const [content, setContent] = useState<string>();
  const [overview, setOverview] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ owner: repository.owner, repo: repository.repo });
    request<{ content: string; overview?: string }>(`/api/knowledge?${params}`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setContent(result.content);
          setOverview(result.overview);
        }
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, [repository.owner, repository.repo]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await update("/api/knowledge", { owner: repository.owner, repo: repository.repo, content }, "PUT");
      setNotice("Knowledge base saved.");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="knowledge-form" onSubmit={(event) => void save(event)}>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {notice && <p className="message success-message" role="status">{notice}</p>}
      {overview && <details className="review-addon"><summary>Generated repository overview</summary><pre>{overview}</pre></details>}
      {content === undefined ? !error && <p className="subtle" role="status">Loading knowledge base…</p> : (
        <>
          <label>Repository context (Markdown)
            <textarea rows={7} maxLength={30_000} value={content} onChange={(event) => setContent(event.target.value)} />
          </label>
          <button type="submit" className="button secondary" disabled={saving}>{saving ? "Saving…" : "Save context"}</button>
        </>
      )}
    </form>
  );
}
