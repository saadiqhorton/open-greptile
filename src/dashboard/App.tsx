import { useCallback, useEffect, useState } from "react";
import { errorMessage, request } from "./api";
import type { History } from "./api";
import { ReviewTable } from "./components/ReviewTable";
import { WorkerSettings } from "./components/WorkerSettings";
import { WorkerStatus } from "./components/WorkerStatus";

export function App() {
  const [page, setPage] = useState<"reviews" | "settings">("reviews");
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState("");
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await request<History>("/api/history", { signal });
      if (!signal?.aborted) {
        setHistory(result);
        setError("");
      }
    } catch (reason) {
      if (!signal?.aborted) setError(errorMessage(reason));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const interval = window.setInterval(() => void refresh(controller.signal), 5000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [refresh]);

  const jobs = history?.jobs ?? [];

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">Skip to content</a>
      <aside className="side-nav">
        <div className="brand">
          <span aria-hidden="true" className="brand-mark"><span /><span /><span /></span>
          <div>Open Greptile <small>PR review</small></div>
        </div>
        <nav className="side-nav-links" aria-label="Dashboard">
          <button type="button" aria-current={page === "reviews" ? "page" : undefined} onClick={() => setPage("reviews")}>Reviews</button>
          <button type="button" aria-current={page === "settings" ? "page" : undefined} onClick={() => setPage("settings")}>Settings</button>
        </nav>
        <div className="side-nav-footer"><WorkerStatus worker={history?.worker} connectionProblem={Boolean(error)} /><span className="privacy-note">Review data stays with this instance.</span></div>
      </aside>
      <main className="workspace" id="main">
        <header className="workspace-header">
          <div>
            <span className="eyebrow">OPEN GREPTILE <span aria-hidden="true">/</span> {page === "reviews" ? "REVIEWS" : "SETTINGS"}</span>
            <h1>{page === "reviews" ? "Review inbox" : "Settings"}</h1>
            <p>{page === "reviews" ? "Triage pull requests, inspect review findings, and decide what to fix." : "Manage review providers and publication settings."}</p>
          </div>
          {page === "reviews" && <div className="workspace-actions"><button className="button secondary refresh" type="button" onClick={() => void refresh()} aria-label="Refresh reviews">Refresh</button></div>}
        </header>
        {error && <p className="message error-message" role="alert">{error}</p>}
        {page === "reviews" ? (
          history ? <ReviewTable jobs={jobs} refresh={refresh} /> : !error && <p className="subtle" role="status">Loading review history…</p>
        ) : <WorkerSettings worker={history?.worker} refresh={refresh} />}
      </main>
    </div>
  );
}
