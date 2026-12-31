import { useCallback, useEffect, useRef, useState } from "react";
import { shortcutsFor, useHotkeys } from "./hotkeys";
import { request, errorMessage } from "./api";
import type { History, RepositorySettings } from "./api";
import { BoardSkeleton, ReviewTable } from "./components/ReviewTable";
import { WorkerSettings } from "./components/WorkerSettings";
import { SetupPage } from "./components/SetupPage";
import { WorkerStatus } from "./components/WorkerStatus";
import { AnalyticsPage } from "./components/AnalyticsPage";
import { SecurityOverviewPage } from "./components/SecurityOverviewPage";
import { RepositoriesPage } from "./components/RepositoriesPage";
import { useDashboardLocation, readLocation } from "./location";
import type { ReviewTab } from "./location";
import type { FlowcheckTab } from "./location";
import { readSelection, writeSelection } from "./flow-viewer-state";
import type { FlowSelection } from "./flow-viewer-state";
import { FlowcheckPage } from "./components/FlowcheckPage";
import { getRunSettings } from "./flowcheck-admin-api";
import { PanelResize, usePanelWidth } from "./components/PanelResize";
import type { CSSProperties } from "react";

// The worker returns at most 100 jobs (the Convex history window).
const pageSize = 20;
const maxLimit = 100;
const chatQuestionSelector = ".chat-composer textarea";

/** Whether Flowcheck is on for any repository: the organization setting, or a repository that turns it on. */
async function flowcheckEnabledAnywhere(): Promise<boolean> {
  const organization = await getRunSettings("*");
  if (organization.effective.enabled) return true;
  const { repositories } = await request<{ repositories: RepositorySettings[] }>("/api/settings");
  const own = await Promise.all(repositories.map((repository) => getRunSettings(`${repository.owner}/${repository.repo}`)));
  return own.some((view) => view.overrides.enabled === true);
}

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

  // Flowcheck leaves the navigation only while every repository has it off: the organization setting is off and no repository turns it back on.
  // It starts shown, so a default install never flashes the item away, and a failed check keeps the last answer.
  const [flowcheckShown, setFlowcheckShown] = useState(true);
  const refreshFlowcheckNav = useCallback(async (signal?: AbortSignal) => {
    try {
      const shown = await flowcheckEnabledAnywhere();
      if (!signal?.aborted) setFlowcheckShown(shown);
    } catch {
      /* keep the last answer: a failed check must not remove the item */
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refreshFlowcheckNav(controller.signal);
    const interval = window.setInterval(() => void refreshFlowcheckNav(controller.signal), 5000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [refreshFlowcheckNav]);

  const worker = history?.worker;
  const coordinatorUnavailable = worker?.coordinatorUnavailable === true;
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
    navigate({ ...location, page: "reviews", review: location.review, tab }, "replace");
  }, [navigate, location]);
  const selectFlowSelection = useCallback((selection: FlowSelection) => {
    navigate(readLocation(writeSelection(window.location.search, selection)), "replace");
  }, [navigate]);
  // A tour heading, a chat reference or a "View in diff" action opens the diff at that file and line.
  const openFinding = useCallback((review: string, file: string, line?: number) => {
    navigate({ page: "reviews", review, tab: "diff", file, ...(line === undefined ? {} : { line }) }, "replace");
  }, [navigate]);
  const showPage = (next: typeof page) => {
    if (next === page) return;
    navigate(next === "reviews" ? { page: "reviews", review: lastReview.current, tab: "review" } : next === "flowcheck" ? { page: "flowcheck", tab: "attention", repo: location.repo } : { page: next, tab: "review" });
  };
  const selectFlowcheckTab = useCallback((tab: FlowcheckTab) => {
    navigate({ page: "flowcheck", tab, repo: location.repo }, "replace");
  }, [navigate, location.repo]);
  const selectFlowcheckRepository = useCallback((repo: string) => {
    navigate({ page: "flowcheck", tab: location.tab as FlowcheckTab, repo }, "replace");
  }, [navigate, location.tab]);

  const [navOpen, setNavOpen] = useState(() => {
    try { return window.localStorage.getItem("ogr-nav") !== "closed"; } catch { return true; }
  });
  const navPanel = usePanelWidth("navigation");
  const [help, setHelp] = useState(false);
  const toggleNav = useCallback(() => setNavOpen((open) => {
    try { window.localStorage.setItem("ogr-nav", open ? "closed" : "open"); } catch { /* the preference is optional */ }
    return !open;
  }), []);
  useHotkeys((key) => {
    if (key === "mod+b") { toggleNav(); return true; }
    if (key === "?") { setHelp((open) => !open); return true; }
    if (key === "Escape" && help) { setHelp(false); return true; }
  });
  // The question box is where letter keys are typed, so the list drops the chat shortcuts while it has focus.
  const [chatFocused, setChatFocused] = useState(false);
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => setChatFocused(event.target instanceof Element && event.target.matches(chatQuestionSelector));
    const onFocusOut = () => setChatFocused(false);
    window.addEventListener("focusin", onFocusIn);
    window.addEventListener("focusout", onFocusOut);
    return () => {
      window.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("focusout", onFocusOut);
    };
  }, []);
  const current = page === "reviews" ? jobs.find((job) => job.id === location.review) : undefined;
  const nav = (
    <>
      <button type="button" aria-current={page === "reviews" ? "page" : undefined} onClick={() => showPage("reviews")}>Reviews</button>
      {flowcheckShown && <button type="button" aria-current={page === "flowcheck" ? "page" : undefined} onClick={() => showPage("flowcheck")}>Flowcheck</button>}
      <button type="button" aria-current={page === "analytics" ? "page" : undefined} onClick={() => showPage("analytics")}>Analytics</button>
      <button type="button" aria-current={page === "security" ? "page" : undefined} onClick={() => showPage("security")}>Security</button>
      <button type="button" aria-current={page === "repositories" ? "page" : undefined} onClick={() => showPage("repositories")}>Repositories</button>
      <button type="button" aria-current={page === "settings" ? "page" : undefined} onClick={() => showPage("settings")}>Settings</button>
      {/* The demo runs on fixtures, so there is nothing to set up there. */}
      {history && !history.worker.demo && <button type="button" aria-current={page === "setup" ? "page" : undefined} onClick={() => showPage("setup")}>Setup</button>}
    </>
  );

  return (
    <div className="app-shell" data-nav={navOpen ? "open" : "closed"} style={navPanel.width ? { "--navigation-width": `${navPanel.width}px` } as CSSProperties : undefined}>
      <a className="skip-link" href="#main">Skip to content</a>
      <aside className="side-nav" id="dashboard-sidebar">
        <div className="brand"><span aria-hidden="true" className="brand-mark" />OpenGreptile</div>
        <nav className="side-nav-links" aria-label="Dashboard">{nav}</nav>
        <div className="side-nav-footer"><WorkerStatus worker={history?.worker} connectionProblem={Boolean(error)} />{history?.worker.signedIn && <form className="signed-in" method="post" action="/logout"><span>Signed in as <strong>{history.worker.signedIn}</strong></span><span className="signed-in-actions"><a className="button" href="/account/password">Change password</a><button className="button" type="submit">Sign out</button></span></form>}<span className="nav-hint"><span>Hide sidebar</span><kbd>⌘B</kbd></span><span className="privacy-note">Review data stays with this instance.</span></div>
      </aside>
      {navOpen && <PanelResize panelId="dashboard-sidebar" label="Resize navigation" min={132} max={296} fraction={0.25} onResize={navPanel.resize} />}
      <main className="workspace" id="main" data-page={page}>
        <header className="top-bar">
          <h1 className="top-title">{page === "reviews" ? "Review inbox" : page === "flowcheck" ? "Flowcheck" : page === "setup" ? "Setup" : page === "analytics" ? "Analytics" : page === "security" ? "Security Overview" : page === "repositories" ? "Repositories" : "Settings"}</h1>
          {current && <><span className="crumb-sep" aria-hidden="true">/</span><span className="crumb-current"><span className="mono">{current.owner}/{current.repo} #{current.number}</span></span></>}
          <nav className="top-links" aria-label="Dashboard">{nav}</nav>
          <div className="sp">
            {history?.worker.demo && <span className="mode">Demo mode</span>}
            {page === "reviews" && <button className="button refresh" type="button" onClick={() => void refresh()} aria-label="Refresh reviews">Refresh</button>}
            <button className="icon-button" type="button" aria-label="Keyboard shortcuts" aria-expanded={help} aria-controls="shortcut-list" onClick={() => setHelp((open) => !open)}>
              <svg className="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="4" width="13" height="8" rx="1.5" /><path d="M4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 9.6h6" /></svg>
            </button>
          </div>
        </header>
        {help && <div className="shortcuts" id="shortcut-list" role="region" aria-label="Keyboard shortcuts"><h2>Keyboard shortcuts</h2><dl>{shortcutsFor({ page, reviewOpen: Boolean(location.review), chatFocused }).map((item) => <div key={item.keys} className="shortcut-row"><dt>{item.keys}</dt><dd>{item.label}</dd></div>)}</dl></div>}
        <div className="workspace-body">
          {error && <p className="message error-message" role="alert">{error}</p>}
          {coordinatorUnavailable && page !== "setup" && (
            <p className="message error-message" role="alert">
              Review history is unavailable because the worker can’t reach its Convex review queue. <a href="/?page=setup#setup-convex">Check Convex setup</a>.
            </p>
          )}
          {page === "repositories" ? <RepositoriesPage /> : page === "reviews" ? (
            coordinatorUnavailable ? null : history ? <ReviewTable
              jobs={jobs}
              refresh={refresh}
              selectedId={location.review}
              tab={location.tab as ReviewTab}
              file={location.file}
              line={location.line}
              flowSelection={readSelection(window.location.search)}
              onFlowSelectionChange={selectFlowSelection}
              onSelect={selectReview}
              onTabChange={selectTab}
              onOpenFinding={openFinding}
              resolving={resolvingReview}
              hasMore={hasMore}
              loadingMore={loadingMore}
              onLoadMore={loadMore}
              windowLimit={maxLimit}
              onConnect={() => showPage(history.worker.demo || history.worker.configured ? "settings" : "setup")}
            /> : !error && <BoardSkeleton />
          ) : page === "setup" ? <SetupPage onChanged={() => void refresh()} /> : page === "flowcheck" ? <FlowcheckPage tab={location.tab as FlowcheckTab} repo={location.repo} onTabChange={selectFlowcheckTab} onRepositoryChange={selectFlowcheckRepository} /> : page === "analytics" ? <AnalyticsPage /> : page === "security" ? <SecurityOverviewPage onOpenReview={selectReview} /> : <WorkerSettings worker={history?.worker} refresh={refresh} flowcheckHidden={!flowcheckShown} onOpenFlowcheck={() => navigate({ page: "flowcheck", tab: "configuration", repo: location.repo })} />}
        </div>
      </main>
    </div>
  );
}
