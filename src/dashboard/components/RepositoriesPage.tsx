import { useCallback, useEffect, useState } from "react";
import { errorMessage, request, update } from "../api";
import type { RepositorySettings, Settings } from "../api";
import "../repositories.css";

/** A repository is enabled unless its own review settings, or the organization defaults it inherits, turn reviews off. */
export function isRepositoryEnabled(repository: RepositorySettings, organizationReview: Settings["organizationReview"]) {
  return (repository.review?.enabled ?? organizationReview?.enabled) !== false;
}

function keyOf(repository: RepositorySettings) {
  return `${repository.owner}/${repository.repo}`;
}

/**
 * Settings → Repositories: the per-repository review switch. Saving sends the repository's whole review
 * object back with `enabled` changed, because the worker replaces `review` as one value.
 */
export function RepositoriesPage() {
  const [repositories, setRepositories] = useState<RepositorySettings[]>();
  const [organizationReview, setOrganizationReview] = useState<Settings["organizationReview"]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    const settings = await request<Settings>("/api/settings", { signal });
    setRepositories(settings.repositories);
    setOrganizationReview(settings.organizationReview);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch((reason) => {
      if (controller.signal.aborted) return;
      setFailed(true);
      setMessage(errorMessage(reason));
    });
    return () => controller.abort();
  }, [load]);

  async function setEnabled(targets: RepositorySettings[], enabled: boolean) {
    if (targets.length === 0) return;
    setBusy(true);
    setMessage("");
    try {
      for (const repository of targets) {
        await update("/api/settings", {
          owner: repository.owner,
          repo: repository.repo,
          review: { ...repository.review, enabled },
        }, "PATCH");
      }
      await load();
      setSelected([]);
      setFailed(false);
      setMessage(enabled ? `Enabled ${targets.length} ${targets.length === 1 ? "repository" : "repositories"}.` : `Disabled ${targets.length} ${targets.length === 1 ? "repository" : "repositories"}.`);
    } catch (reason) {
      setFailed(true);
      setMessage(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  function toggleSelected(key: string) {
    setSelected((current) => current.includes(key) ? current.filter((item) => item !== key) : [...current, key]);
  }

  const all = repositories ?? [];
  const selectedRepositories = all.filter((repository) => selected.includes(keyOf(repository)));
  const disabledRepositories = all.filter((repository) => !isRepositoryEnabled(repository, organizationReview));

  return (
    <section className="repositories-page" aria-labelledby="repositories-heading">
      <header className="repositories-head">
        <div>
          <h2 id="repositories-heading">Repositories</h2>
          <p className="subtle">Each repository has a review status. Changing it updates that repository&rsquo;s review settings.</p>
        </div>
        <div className="repositories-actions">
          <button className="button" type="button" disabled={busy || selectedRepositories.length === 0} onClick={() => void setEnabled(selectedRepositories, true)}>Enable selected</button>
          <button className="button" type="button" disabled={busy || disabledRepositories.length === 0} onClick={() => void setEnabled(disabledRepositories, true)}>Enable all</button>
        </div>
      </header>
      {message && <p className={failed ? "message error-message" : "message"} role={failed ? "alert" : "status"}>{message}</p>}
      {repositories === undefined ? (
        !failed && <p className="subtle">Loading repositories…</p>
      ) : repositories.length === 0 ? (
        <p className="subtle">No repositories are connected yet.</p>
      ) : (
        <table className="repositories-table">
          <thead>
            <tr>
              <th scope="col"><input type="checkbox" aria-label="Select all repositories" disabled={busy} checked={selected.length === all.length} onChange={(event) => setSelected(event.target.checked ? all.map(keyOf) : [])} /></th>
              <th scope="col">Repository</th>
              <th scope="col">Status</th>
              <th scope="col"><span className="sr-only">Action</span></th>
            </tr>
          </thead>
          <tbody>
            {all.map((repository) => {
              const key = keyOf(repository);
              const enabled = isRepositoryEnabled(repository, organizationReview);
              return (
                <tr key={key}>
                  <td><input type="checkbox" aria-label={`Select ${key}`} disabled={busy} checked={selected.includes(key)} onChange={() => toggleSelected(key)} /></td>
                  <td className="mono">{key}</td>
                  <td><span className="repository-status" data-status={enabled ? "enabled" : "disabled"}>{enabled ? "Enabled" : "Disabled"}</span></td>
                  <td><button className="button" type="button" disabled={busy} aria-label={`${enabled ? "Disable" : "Enable"} ${key}`} onClick={() => void setEnabled([repository], !enabled)}>{enabled ? "Disable" : "Enable"}</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
