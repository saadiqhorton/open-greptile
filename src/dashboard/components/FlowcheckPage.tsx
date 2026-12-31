import { useEffect, useRef, useState } from "react";
import { errorMessage, request } from "../api";
import type { RepositorySettings } from "../api";
import type { FlowcheckTab } from "../location";
import { FlowcheckAttention } from "./FlowcheckAttention";
import { FlowcheckConfiguration } from "./FlowcheckConfiguration";
import { FlowcheckEnvironment } from "./FlowcheckEnvironment";
import { FlowcheckFlows } from "./FlowcheckFlows";
import { FlowcheckRuns } from "./FlowcheckRuns";
import { FlowcheckSandbox } from "./FlowcheckSandbox";
import "../flowcheck-page.css";

/**
 * The tabs of a repository's surface. The flows tab keeps a draft in progress reachable: the flow component stays mounted and only its detail pane is hidden, so switching away never strands an open editor.
 */
const tabs: Array<{ id: FlowcheckTab; label: string }> = [
  { id: "flows", label: "Flows" },
  { id: "attention", label: "Needs your attention" },
  { id: "runs", label: "Previous runs" },
  { id: "environments", label: "Environment" },
  { id: "configuration", label: "Settings" },
];

function repositoryName(repository: RepositorySettings): string {
  return `${repository.owner}/${repository.repo}`;
}

/**
 * The Flowcheck workspace. The page owns the repository choice: it is read from the URL, written back on a change, and handed to the tab content, which therefore keeps no selector of its own.
 */
export function FlowcheckPage({
  tab,
  repo,
  onTabChange,
  onRepositoryChange,
}: {
  tab: FlowcheckTab;
  repo?: string;
  onTabChange: (tab: FlowcheckTab) => void;
  onRepositoryChange: (repo: string) => void;
}) {
  const [repositories, setRepositories] = useState<RepositorySettings[]>();
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [rail, setRail] = useState<HTMLElement | null>(null);
  const [openFlowRequest, setOpenFlowRequest] = useState<{ id: string }>();
  /** Drops a response that a later attempt or an unmount has already overtaken. */
  const latest = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = ++latest.current;
    setLoadError("");
    request<{ repositories: RepositorySettings[] }>("/api/settings", { signal: controller.signal })
      .then((settings) => {
        if (controller.signal.aborted || load !== latest.current) return;
        setRepositories(settings.repositories);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || load !== latest.current) return;
        setRepositories(undefined);
        setLoadError(errorMessage(reason));
      });
    return () => controller.abort();
  }, [attempt]);

  const names = (repositories ?? []).map(repositoryName);
  // A link to a repository that is no longer configured falls back to the first, so the page never shows a repository the worker does not have.
  const selected = names.find((name) => name.toLowerCase() === repo?.toLowerCase()) ?? names[0] ?? "";
  useEffect(() => {
    if (selected && selected.toLowerCase() !== repo?.toLowerCase()) onRepositoryChange(selected);
  }, [onRepositoryChange, repo, selected]);

  const loading = repositories === undefined && !loadError;
  const placeholder = loadError ? "Repositories unavailable" : loading ? "Loading repositories…" : "No repositories";

  const [owner, name] = selected.split("/");
  const showFlows = () => { if (tab !== "flows") onTabChange("flows"); };
  const openFlow = (id: string) => {
    setOpenFlowRequest({ id });
    onTabChange("flows");
  };

  return (
    <section className="flowcheck-page" aria-label="Flowcheck">
      <aside className="flowcheck-rail" aria-label="Flowcheck tree">
        <h2 className="flowcheck-rail-title">Flowcheck</h2>
        <div className="flowcheck-rail-body" ref={setRail} />
      </aside>
      <div className="flowcheck-main">
        <label className="flowcheck-page-repository">
          Repository
          <select value={selected} disabled={names.length === 0} onChange={(event) => onRepositoryChange(event.target.value)}>
            {!selected && <option value="">{placeholder}</option>}
            {repositories?.map((repository) => {
              const label = repositoryName(repository);
              return <option key={label} value={label}>{label}</option>;
            })}
          </select>
        </label>
        <nav className="flowcheck-page-tabs" role="tablist" aria-label="Flowcheck sections" onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const index = Math.max(0, tabs.findIndex((item) => item.id === tab));
          const next = (index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
          onTabChange(tabs[next].id);
          document.getElementById(`flowcheck-tab-${tabs[next].id}`)?.focus();
        }}>
          {tabs.map((item) => (
            <button key={item.id} type="button" role="tab" id={`flowcheck-tab-${item.id}`} aria-controls="flowcheck-page-panel" aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} onClick={() => onTabChange(item.id)}>
              {item.label}
            </button>
          ))}
        </nav>
        <div className="flowcheck-page-panel" id="flowcheck-page-panel" role="tabpanel" aria-label={tab === "flows" ? "Flow" : undefined} aria-labelledby={tab === "flows" ? undefined : `flowcheck-tab-${tab}`} aria-busy={loading || undefined}>
          {loadError && (
            <div className="flowcheck-page-status">
              <p className="message error-message" role="alert">{loadError}</p>
              <button type="button" className="button secondary" onClick={() => setAttempt((count) => count + 1)}>Try again</button>
            </div>
          )}
          {tab === "environments" && <FlowcheckSandbox />}
          {repositories && (
            <>
              {tab === "attention" && owner && name && <FlowcheckAttention owner={owner} repo={name} onOpenFlow={openFlow} onOpenEnvironment={() => onTabChange("environments")} />}
              {tab === "runs" && owner && name && <FlowcheckRuns owner={owner} repo={name} />}
              {tab === "configuration" && <FlowcheckConfiguration repositories={repositories} chosenRepository={selected || undefined} onRepositoryChange={onRepositoryChange} />}
              {tab === "environments" && <FlowcheckEnvironment repositories={repositories} chosenRepository={selected || undefined} onRepositoryChange={onRepositoryChange} />}
              <FlowcheckFlows repositories={repositories} chosenRepository={selected || undefined} onRepositoryChange={onRepositoryChange} rail={rail} showDetail={tab === "flows"} onOpenFlows={showFlows} openFlowRequest={openFlowRequest} />
            </>
          )}
        </div>
      </div>
    </section>
  );
}
