import { useEffect, useRef, useState } from "react";
import { errorMessage, request } from "../api";
import type { RepositorySettings, Settings, Worker } from "../api";
import { ApiKeys } from "./ApiKeys";
import { FlowcheckConfiguration } from "./FlowcheckConfiguration";
import { PolicyTester } from "./PolicyTester";
import { RepositorySection } from "./RepositorySection";
import { OrganizationReviewDefaults } from "./ReviewSettingsFields";
import type { SettingsSection } from "./ReviewSettingsFields";

type PageSection = SettingsSection | "general" | "flowcheck" | "tester";

const navigation: { group: string; items: { id: PageSection; label: string; lead: string }[] }[] = [
  { group: "General", items: [{ id: "general", label: "Worker and API keys", lead: "Worker connection status and the API keys that let other tools call this instance." }] },
  {
    group: "Reviews",
    items: [
      { id: "run", label: "When reviews run", lead: "How strict reviews are, how deep they go, and what starts one." },
      { id: "model", label: "Model and publishing", lead: "Which model reviews a repository, and whether findings wait for you to publish them." },
      { id: "output", label: "What gets posted", lead: "What a review posts to the pull request and how its summary looks." },
      { id: "approve", label: "Who can approve", lead: "When a clean review may approve a pull request on its own." },
      { id: "filters", label: "What gets skipped", lead: "Pull requests and files a review skips, and what must match to include one." },
      { id: "rules", label: "Rules and context", lead: "Rules the reviewer must follow, extra context, and the repository knowledge base." },
    ],
  },
  { group: "Flowcheck", items: [{ id: "flowcheck", label: "Defaults", lead: "Defaults for every repository. Environments and flows are managed per repository on the Flowcheck page." }] },
  { group: "Tools", items: [{ id: "tester", label: "Rule tester", lead: "See which rules, minimum severity and comment settings apply to a sample diff, and exactly what would be posted." }] },
];
const sections = navigation.flatMap((group) => group.items);
const reviewSections: readonly PageSection[] = ["run", "model", "output", "approve", "filters", "rules"];

/** Anchors from the old single-page layout still open the matching section. */
const legacyAnchors: Record<string, PageSection> = {
  "settings-worker": "general",
  "settings-api-keys": "general",
  "settings-repositories": "run",
  "settings-organization-review": "run",
  "settings-auto-approve": "approve",
  "settings-flowcheck": "flowcheck",
  "settings-rule-tester": "tester",
};

function sectionFromHash(): PageSection {
  const hash = window.location.hash.replace(/^#/, "");
  return sections.find((item) => item.id === hash)?.id ?? legacyAnchors[hash] ?? "run";
}

const organizationScope = "*";
const scopeName = (repository: RepositorySettings) => `${repository.owner}/${repository.repo}`;
const overrideCount = (review: RepositorySettings["review"]) => (review ? Object.keys(review).length : 0);

export function WorkerSettings({ worker, refresh, flowcheckHidden = false, onOpenFlowcheck }: { worker?: Worker; refresh: () => Promise<void>; flowcheckHidden?: boolean; onOpenFlowcheck: () => void }) {
  const [settings, setSettings] = useState<Settings>();
  const [error, setError] = useState("");
  const [section, setSection] = useState<PageSection>(sectionFromHash);
  const [scope, setScope] = useState(organizationScope);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);

  useEffect(() => {
    const controller = new AbortController();
    request<Settings>("/api/settings", { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setSettings(value);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const onHashChange = () => setSection(sectionFromHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.scrollIntoView({ block: "start" });
  }, [section]);

  function choose(next: PageSection) {
    setSection(next);
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#${next}`);
  }

  const connection = !worker ? "Connecting" : worker.coordinatorUnavailable ? "Convex unavailable" : worker.active ? "Online" : "Offline";
  const current = sections.find((item) => item.id === section) ?? sections[1];
  const isReviewSection = reviewSections.includes(section);
  const repositories = settings?.repositories ?? [];
  const activeScope = scope === organizationScope || repositories.some((repository) => scopeName(repository) === scope) ? scope : organizationScope;
  const lead = isReviewSection
    ? activeScope === organizationScope
      ? `${current.lead} Every repository starts from these, and a repository can override any of them.`
      : `${current.lead} ${activeScope} uses the organization defaults except where you change a setting here; its own config file overrides both.`
    : current.lead;

  return (
    <div className="settings-shell">
      <nav className="settings-subnav" aria-label="Settings sections">
        {navigation.map((group) => (
          <div key={group.group} className="settings-subnav-section">
            <span className="settings-subnav-group">{group.group}</span>
            {group.items.map((item) => (
              <button key={item.id} type="button" aria-current={item.id === section ? "page" : undefined} onClick={() => choose(item.id)}>{item.label}</button>
            ))}
          </div>
        ))}
      </nav>

      <div className="settings-main">
        <header className="settings-page-head">
          <div>
            <h2 ref={headingRef} tabIndex={-1}>{current.label}</h2>
            <p className="settings-lead">{lead}</p>
          </div>
          {isReviewSection && settings && repositories.length > 0 && (
            repositories.length <= 5 ? (
              <div className="scope-tabs" role="tablist" aria-label="Settings scope">
                <button type="button" role="tab" aria-selected={activeScope === organizationScope} onClick={() => setScope(organizationScope)}>
                  Organization defaults{overrideCount(settings.organizationReview) > 0 && <span className="count" title={`${overrideCount(settings.organizationReview)} settings changed from the worker defaults`}>{overrideCount(settings.organizationReview)}</span>}
                </button>
                {repositories.map((repository) => {
                  const name = scopeName(repository);
                  const changed = overrideCount(repository.review);
                  return (
                    <button key={name} type="button" role="tab" aria-selected={activeScope === name} onClick={() => setScope(name)}>
                      {name}{changed > 0 && <span className="count" title={`${changed} settings changed from the organization defaults`}>{changed}</span>}
                    </button>
                  );
                })}
              </div>
            ) : (
              <label className="settings-scope-select">Settings for
                <select value={activeScope} onChange={(event) => setScope(event.target.value)}>
                  <option value={organizationScope}>Organization defaults</option>
                  {repositories.map((repository) => <option key={scopeName(repository)} value={scopeName(repository)}>{scopeName(repository)}</option>)}
                </select>
              </label>
            )
          )}
        </header>

        {isReviewSection && error && <p className="message error-message" role="alert">{error}</p>}
        {isReviewSection && !settings && !error && <p className="subtle" role="status">Loading settings…</p>}
        {isReviewSection && settings?.repositories.length === 0 && <p className="settings-empty">No repositories are available yet. Organization defaults still apply to every repository you add.</p>}
        {settings && (
          <>
            <OrganizationReviewDefaults value={settings.organizationReview} onSaved={() => void refresh()} section={isReviewSection ? section as SettingsSection : undefined} active={isReviewSection && activeScope === organizationScope} />
            {repositories.map((repository) => (
              <RepositorySection
                key={scopeName(repository)}
                repository={repository}
                providers={settings.providers}
                defaultMode={worker?.mode}
                onSaved={() => void refresh()}
                section={isReviewSection ? section as SettingsSection : undefined}
                active={isReviewSection && activeScope === scopeName(repository)}
              />
            ))}
          </>
        )}

        <div className="settings-panel" id="settings-worker" hidden={section !== "general"}>
          <section className="card settings-section worker-overview">
            <h3 className="settings-card-title">Worker</h3>
            <dl className="settings-pairs worker-overview-values">
              <div><dt>Connection</dt><dd className="worker-overview-connection"><span className="worker-indicator" data-online={worker?.active === true} aria-hidden="true" />{connection}</dd></div>
              <div><dt>Default provider</dt><dd>{settings?.providers.find((provider) => provider.id === worker?.provider)?.label ?? worker?.provider ?? "—"}</dd></div>
              <div><dt>Default publication</dt><dd>{worker ? worker.mode === "automatic" ? "Automatic" : "Preview" : "—"}</dd></div>
            </dl>
          </section>
          <ApiKeys />
        </div>

        <div className="settings-panel" hidden={section !== "flowcheck"}>
          {flowcheckHidden ? (
            <section className="card settings-section" id="settings-flowcheck">
              <h3 className="settings-card-title">Flowcheck is off</h3>
              <p className="subtle">Flowcheck is turned off for all repositories, so it is not in the navigation. Turn it on in the Flowcheck configuration.</p>
              <a className="button secondary" href="/?page=flowcheck&tab=configuration" onClick={(event) => { event.preventDefault(); onOpenFlowcheck(); }}>Open Flowcheck configuration</a>
            </section>
          ) : (
            <div className="settings-flowcheck" id="settings-flowcheck">
              {settings ? <FlowcheckConfiguration repositories={settings.repositories} /> : <p className="subtle" role="status">Loading settings…</p>}
              <a className="button secondary" href="/?page=flowcheck&tab=configuration" onClick={(event) => { event.preventDefault(); onOpenFlowcheck(); }}>Open one repository's Flowcheck settings</a>
            </div>
          )}
        </div>

        <div className="settings-panel" id="settings-rule-tester" hidden={section !== "tester"}>
          <section className="card settings-section">
            {settings ? <PolicyTester repositories={settings.repositories} /> : <p className="subtle" role="status">Loading settings…</p>}
          </section>
        </div>
      </div>
    </div>
  );
}
