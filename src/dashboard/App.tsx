import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage, request } from "./api";
import type { History } from "./api";
import { ReviewTable } from "./components/ReviewTable";
import { WorkerSettings } from "./components/WorkerSettings";
import { WorkerStatus } from "./components/WorkerStatus";
import { useDashboardLocation } from "./location";
import type { ReviewTab } from "./location";

// The worker returns at most 100 jobs (the Convex history window).
const pageSize = 20;
const maxLimit = 100;

export function App() {
  const [location, navigate] = useDashboardLocation();
  const { page } = location;
  const lastReview = useRef(location.review);
  if (location.review) lastReview.current = location.review;
  const [limit, setLimit] = useState(pageSize);
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState("");
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await request<History>(`/api/history?limit=${limit}`, { signal });
      if (!signal?.aborted) {
        setHistory(result);
        setError("");
      }
    } catch (reason) {
      if (!signal?.aborted) setError(errorMessage(reason));
    }
  }, [limit]);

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
  const moreOnServer = Boolean(history?.hasMore);
  const loadingMore = moreOnServer && jobs.length < limit;
  // At the 100-job window there is nothing left to ask for, unless that last page is still on its way.
  const hasMore = moreOnServer && (limit < maxLimit || loadingMore);
  // A deep link can name a review older than the loaded pages: keep loading pages until it is found or none are left.
  const resolvingReview = Boolean(page === "reviews" && location.review && history && hasMore && !jobs.some((job) => job.id === location.review));

  useEffect(() => {
    if (resolvingReview && !loadingMore) setLimit((current) => Math.min(maxLimit, current + pageSize));
  }, [resolvingReview, loadingMore]);

  const loadMore = useCallback(() => setLimit((current) => Math.min(maxLimit, current + pageSize)), []);
  const selectReview = useCallback((review: string, mode: "push" | "replace" = "push") => {
    navigate({ page: "reviews", review, tab: "review" }, mode);
  }, [navigate]);
  const selectTab = useCallback((tab: ReviewTab) => {
    navigate({ page: "reviews", review: location.review, tab }, "replace");
  }, [navigate, location.review]);
  const showPage = (next: typeof page) => {
    if (next === page) return;
    navigate(next === "settings" ? { page: "settings", tab: "review" } : { page: "reviews", review: lastReview.current, tab: "review" });
  };

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">Skip to content</a>
      <aside className="side-nav">
        <div className="brand">
          <span aria-hidden="true" className="brand-mark"><span /><span /><span /></span>
          <div>Open Greptile <small>PR review</small></div>
        </div>
        <nav className="side-nav-links" aria-label="Dashboard">
          <button type="button" aria-current={page === "reviews" ? "page" : undefined} onClick={() => showPage("reviews")}>Reviews</button>
          <button type="button" aria-current={page === "settings" ? "page" : undefined} onClick={() => showPage("settings")}>Settings</button>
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
          history ? <ReviewTable
            jobs={jobs}
            refresh={refresh}
            selectedId={location.review}
            tab={location.tab}
            onSelect={selectReview}
            onTabChange={selectTab}
            resolving={resolvingReview}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onLoadMore={loadMore}
            windowLimit={maxLimit}
          /> : !error && <p className="subtle" role="status">Loading review history…</p>
        ) : <WorkerSettings worker={history?.worker} refresh={refresh} />}
      </main>
    </div>
  );
}
