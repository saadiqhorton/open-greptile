import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { errorMessage } from "../api";
import type { RunRule, RunSettings } from "../../flowcheck/types";
import { getRunSettings, listAuthorPreferences, saveAuthorPreference, saveRunSettings } from "../flowcheck-admin-api";
import type { AuthorPreference } from "../flowcheck-admin-api";
import {
  draftFromOverrides,
  generatedFlowOptions,
  newRuleFields,
  organizationScope,
  overridesFromDraft,
  parseLogin,
  ruleConditions,
  runEventOptions,
  setDraftField,
  toggleEvent,
  whenOptions,
} from "../flowcheck-configuration-form";
import type { RuleFields, RunSettingField, RunSettingsDraft } from "../flowcheck-configuration-form";
import "../flowcheck-configuration.css";

interface Repository {
  owner: string;
  repo: string;
}

interface Notice {
  tone: "success" | "error";
  text: string;
}

interface Loaded {
  /** The organization default, resolved. A repository inherits from it. */
  organization: RunSettings;
  inheritedRules: RunRule[];
  scope: string;
}

function labelFor<T extends string>(options: Array<{ value: T; label: string }>, value: T): string {
  return options.find((option) => option.value === value)?.label ?? value;
}

function onOff(value: boolean): string {
  return value ? "on" : "off";
}

export function FlowcheckConfiguration({
  repositories,
  chosenRepository,
  onRepositoryChange,
}: {
  repositories: Repository[];
  chosenRepository?: string;
  onRepositoryChange?: (value: string) => void;
}) {
  const [scope, setScope] = useState(chosenRepository ?? organizationScope);
  const [loaded, setLoaded] = useState<Loaded>();
  const [loadError, setLoadError] = useState("");
  const [reloads, setReloads] = useState(0);
  const [draft, setDraft] = useState<RunSettingsDraft>({});
  const [notice, setNotice] = useState<Notice>();
  const [saving, setSaving] = useState(false);
  const latestLoad = useRef(0);
  const saveGeneration = useRef(0);
  const previousChosenRepository = useRef(chosenRepository);
  const base = useId();

  useEffect(() => {
    if (previousChosenRepository.current === chosenRepository) return;
    previousChosenRepository.current = chosenRepository;
    ++saveGeneration.current;
    setSaving(false);
    setScope(chosenRepository ?? organizationScope);
  }, [chosenRepository]);

  useEffect(() => {
    const load = ++latestLoad.current;
    setLoaded(undefined);
    setLoadError("");
    setNotice(undefined);
    const repositoryRequest = scope === organizationScope ? undefined : getRunSettings(scope);
    Promise.all([getRunSettings(organizationScope), repositoryRequest])
      .then(([organization, own]) => {
        if (load !== latestLoad.current) return;
        const view = own ?? organization;
        setLoaded({ organization: organization.effective, inheritedRules: view.inheritedRules, scope });
        setDraft(draftFromOverrides(view.overrides));
      })
      .catch((reason: unknown) => {
        if (load === latestLoad.current) setLoadError(errorMessage(reason));
      });
  }, [scope, reloads]);

  function setField<K extends RunSettingField>(key: K, value: RunSettings[K] | undefined) {
    setDraft((current) => setDraftField(current, key, value));
    setNotice(undefined);
  }

  function setRules(rules: RuleFields[]) {
    setDraft((current) => ({ ...current, rules }));
    setNotice(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const savingScope = scope;
    const generation = ++saveGeneration.current;
    const result = overridesFromDraft(draft, savingScope);
    if (!result.ok) {
      setNotice({ tone: "error", text: result.problem.message });
      return;
    }
    setSaving(true);
    setNotice(undefined);
    try {
      const saved = await saveRunSettings(savingScope, result.overrides);
      if (generation !== saveGeneration.current) return;
      setLoaded((current) => current && {
        ...current,
        organization: savingScope === organizationScope ? saved.effective : current.organization,
        inheritedRules: saved.inheritedRules,
      });
      setDraft(draftFromOverrides(saved.overrides));
      setNotice({ tone: "success", text: "Flowcheck settings saved." });
    } catch (reason) {
      if (generation === saveGeneration.current) setNotice({ tone: "error", text: errorMessage(reason) });
    } finally {
      if (generation === saveGeneration.current) setSaving(false);
    }
  }

  function chooseScope(value: string) {
    ++saveGeneration.current;
    setSaving(false);
    setScope(value);
    if (value !== organizationScope) onRepositoryChange?.(value);
  }

  return (
    <section className="card settings-section flowcheck-configuration" aria-labelledby={`${base}-title`}>
      <h2 id={`${base}-title`}>Flowcheck</h2>
      <p className="subtle">
        Choose when Flowcheck runs on pull requests. A repository follows the settings for all repositories unless you change them.
      </p>
      <label className="flowcheck-config-scope">Scope
        <select value={scope} disabled={saving} onChange={(event) => chooseScope(event.target.value)}>
          <option value={organizationScope}>All repositories</option>
          {repositories.map((repository) => {
            const value = `${repository.owner}/${repository.repo}`;
            return <option key={value} value={value}>{value}</option>;
          })}
        </select>
      </label>
      {repositories.length === 0 && <p className="flowcheck-config-hint">No repositories are available yet, so only the settings for all repositories apply.</p>}
      {loadError && (
        <div className="flowcheck-config-state">
          <p className="message error-message" role="alert">{loadError}</p>
          <button type="button" className="button secondary" onClick={() => setReloads((count) => count + 1)}>Try again</button>
        </div>
      )}
      {(!loaded || loaded.scope !== scope) && !loadError && <p className="subtle" role="status">Loading Flowcheck settings…</p>}
      {loaded?.scope === scope && (
        <form className="flowcheck-configuration-form" onSubmit={(event) => void save(event)}>
          <RunSettingsFields
            base={base}
            repositoryScope={scope !== organizationScope}
            organization={loaded.organization}
            inheritedRules={loaded.inheritedRules}
            draft={draft}
            saving={saving}
            onField={setField}
            onRules={setRules}
          />
          <div className="flowcheck-config-actions">
            <button className="button primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save Flowcheck settings"}</button>
          </div>
          {notice && <p className={notice.tone === "error" ? "message error-message" : "message success-message"} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</p>}
        </form>
      )}
      <AuthorPreferences base={base} />
    </section>
  );
}

interface RunSettingsFieldsProps {
  base: string;
  repositoryScope: boolean;
  organization: RunSettings;
  inheritedRules: RunRule[];
  draft: RunSettingsDraft;
  saving: boolean;
  onField: <K extends RunSettingField>(key: K, value: RunSettings[K] | undefined) => void;
  onRules: (rules: RuleFields[]) => void;
}

function RunSettingsFields({ base, repositoryScope, organization, inheritedRules, draft, saving, onField, onRules }: RunSettingsFieldsProps) {
  const id = (name: string) => `${base}-${name}`;
  const inherits = (key: RunSettingField) => repositoryScope && draft[key] === undefined;
  const shown = <K extends RunSettingField>(key: K): RunSettings[K] => (draft[key] ?? organization[key]) as RunSettings[K];
  const ownRules = draft.rules ?? [];

  function inheritRow(key: RunSettingField, inheritedText: string) {
    if (!repositoryScope) return null;
    return (
      <label className="flowcheck-config-inherit">
        <input type="checkbox" checked={inherits(key)} disabled={saving} onChange={(event) => onField(key, event.target.checked ? undefined : organization[key])} />
        <span>Same as all repositories <span className="flowcheck-config-hint">(now {inheritedText})</span></span>
      </label>
    );
  }

  function updateRule(index: number, patch: Partial<RuleFields>) {
    onRules(ownRules.map((rule, position) => (position === index ? { ...rule, ...patch } : rule)));
  }

  return (
    <>
      <div className="flowcheck-config-field">
        <label className="flowcheck-config-check" htmlFor={id("enabled")}>
          <input id={id("enabled")} type="checkbox" checked={shown("enabled")} disabled={saving || inherits("enabled")} onChange={(event) => onField("enabled", event.target.checked)} />
          Enable Flowcheck
        </label>
        {inheritRow("enabled", onOff(organization.enabled))}
      </div>

      <div className="flowcheck-config-field">
        <label htmlFor={id("when")}>When Flowcheck runs</label>
        <select id={id("when")} value={shown("when")} disabled={saving || inherits("when")} onChange={(event) => onField("when", event.target.value as RunSettings["when"])}>
          {whenOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        {inheritRow("when", labelFor(whenOptions, organization.when))}
      </div>

      {shown("when") === "sometimes" && (
        <fieldset className="flowcheck-config-fieldset">
          <legend>Rules</legend>
          <p className="flowcheck-config-hint">A pull request that matches any rule starts a run. Inside a rule, every condition that is set must match. Lists are comma-separated.</p>
          {repositoryScope && inheritedRules.length > 0 && (
            <div className="flowcheck-config-inherited">
              <h4>Rules for all repositories</h4>
              <ul className="flowcheck-config-rule-list">
                {inheritedRules.map((rule) => (
                  <li key={rule.id}>
                    <strong>{rule.name}</strong> <span className="flowcheck-config-hint">{ruleConditions(rule).join(" · ")}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <h4>{repositoryScope ? "Rules for this repository" : "Rules"}</h4>
          {ownRules.length === 0 && <p className="flowcheck-config-hint">No rules yet.</p>}
          {ownRules.map((rule, index) => (
            <fieldset key={rule.id} className="flowcheck-config-rule">
              <legend>Rule {index + 1}</legend>
              <div className="flowcheck-config-field">
                <label htmlFor={`${rule.id}-name`}>Name</label>
                <input id={`${rule.id}-name`} type="text" value={rule.name} disabled={saving} onChange={(event) => updateRule(index, { name: event.target.value })} />
              </div>
              <div className="flowcheck-config-field">
                <label htmlFor={`${rule.id}-branches`}>Branches</label>
                <input id={`${rule.id}-branches`} type="text" value={rule.branches} placeholder="main, release/*" disabled={saving} onChange={(event) => updateRule(index, { branches: event.target.value })} />
                <span className="flowcheck-config-hint">Glob patterns on the base branch.</span>
              </div>
              <div className="flowcheck-config-field">
                <label htmlFor={`${rule.id}-labels`}>Labels</label>
                <input id={`${rule.id}-labels`} type="text" value={rule.labels} placeholder="frontend, ui" disabled={saving} onChange={(event) => updateRule(index, { labels: event.target.value })} />
                <span className="flowcheck-config-hint">At least one of these labels is on the pull request.</span>
              </div>
              <div className="flowcheck-config-field">
                <label htmlFor={`${rule.id}-authors`}>Authors</label>
                <input id={`${rule.id}-authors`} type="text" value={rule.authors} placeholder="octo-cat" disabled={saving} onChange={(event) => updateRule(index, { authors: event.target.value })} />
                <span className="flowcheck-config-hint">GitHub logins, in any case.</span>
              </div>
              <div className="flowcheck-config-field">
                <label htmlFor={`${rule.id}-paths`}>File paths</label>
                <input id={`${rule.id}-paths`} type="text" value={rule.paths} placeholder="src/**" disabled={saving} onChange={(event) => updateRule(index, { paths: event.target.value })} />
                <span className="flowcheck-config-hint">Glob patterns. At least one changed file matches.</span>
              </div>
              <div className="flowcheck-config-actions">
                <button type="button" className="button secondary" disabled={saving} onClick={() => onRules(ownRules.filter((_, position) => position !== index))}>Remove rule</button>
              </div>
            </fieldset>
          ))}
          <div className="flowcheck-config-actions">
            <button type="button" className="button secondary" disabled={saving} onClick={() => onRules([...ownRules, newRuleFields(`rule-${Math.random().toString(36).slice(2, 10)}`)])}>Add rule</button>
          </div>
        </fieldset>
      )}

      <fieldset className="flowcheck-config-fieldset">
        <legend>Automatic Flowcheck runs</legend>
        <p className="flowcheck-config-hint">Pull request events that start a run on their own.</p>
        {inheritRow("events", runEventOptions.filter((option) => organization.events.includes(option.event)).map((option) => option.label).join(", ") || "none")}
        {runEventOptions.map((option) => (
          <label key={option.event} className="flowcheck-config-check">
            <input
              type="checkbox"
              checked={shown("events").includes(option.event)}
              disabled={saving || inherits("events")}
              onChange={(event) => onField("events", toggleEvent(shown("events"), option.event, event.target.checked))}
            />
            {option.label}
          </label>
        ))}
      </fieldset>

      <div className="flowcheck-config-field">
        <label className="flowcheck-config-check" htmlFor={id("autoApprove")}>
          <input id={id("autoApprove")} type="checkbox" checked={shown("autoApprove")} disabled={saving || inherits("autoApprove")} onChange={(event) => onField("autoApprove", event.target.checked)} />
          Include results in auto-approve
        </label>
        {inheritRow("autoApprove", onOff(organization.autoApprove))}
      </div>

      <div className="flowcheck-config-field">
        <label className="flowcheck-config-check" htmlFor={id("liveProgress")}>
          <input id={id("liveProgress")} type="checkbox" checked={shown("liveProgress")} disabled={saving || inherits("liveProgress")} onChange={(event) => onField("liveProgress", event.target.checked)} />
          Live progress
        </label>
        <span className="flowcheck-config-hint">Show progress in the pull request comment while a run is going.</span>
        {inheritRow("liveProgress", onOff(organization.liveProgress))}
      </div>

      <div className="flowcheck-config-field">
        <label htmlFor={id("generatedFlows")}>Flows Flowcheck proposes</label>
        <select id={id("generatedFlows")} value={shown("generatedFlows")} disabled={saving || inherits("generatedFlows")} onChange={(event) => onField("generatedFlows", event.target.value as RunSettings["generatedFlows"])}>
          {generatedFlowOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        <span className="flowcheck-config-hint">Flows that Flowcheck proposes wait for a person, or run at once.</span>
        {inheritRow("generatedFlows", labelFor(generatedFlowOptions, organization.generatedFlows))}
      </div>
    </>
  );
}

function AuthorPreferences({ base }: { base: string }) {
  const [preferences, setPreferences] = useState<AuthorPreference[]>();
  const [loadError, setLoadError] = useState("");
  const [reloads, setReloads] = useState(0);
  const [login, setLogin] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const latestLoad = useRef(0);

  useEffect(() => {
    const load = ++latestLoad.current;
    setLoadError("");
    listAuthorPreferences()
      .then((view) => {
        if (load === latestLoad.current) setPreferences(view.preferences);
      })
      .catch((reason: unknown) => {
        if (load === latestLoad.current) setLoadError(errorMessage(reason));
      });
  }, [reloads]);

  async function apply(name: string, value: "default" | "off") {
    setSaving(true);
    setNotice(undefined);
    try {
      const view = await saveAuthorPreference(name, value);
      setPreferences(view.preferences);
      setLogin("");
      setNotice({ tone: "success", text: value === "off" ? `Flowcheck is off for ${name}'s pull requests.` : `${name} uses the default again.` });
    } catch (reason) {
      setNotice({ tone: "error", text: errorMessage(reason) });
    } finally {
      setSaving(false);
    }
  }

  function choose(value: "default" | "off") {
    const name = parseLogin(login);
    if (!name) {
      setNotice({ tone: "error", text: "Enter a GitHub login: letters, digits and single hyphens, up to 39 characters." });
      return;
    }
    void apply(name, value);
  }

  const typed = parseLogin(login);
  const currentlyOff = typed !== undefined && preferences?.some((preference) => preference.login.toLowerCase() === typed.toLowerCase());

  return (
    <section className="flowcheck-config-author" aria-labelledby={`${base}-author`}>
      <h3 id={`${base}-author`}>Flowcheck on my pull requests</h3>
      <p className="flowcheck-config-hint">
        Default follows the settings above. Off stops Flowcheck runs on that person's pull requests, and a flowcheck comment does not start one either.
      </p>
      <div className="flowcheck-config-field">
        <label htmlFor={`${base}-login`}>GitHub login</label>
        <input id={`${base}-login`} type="text" autoComplete="off" value={login} placeholder="octo-cat" disabled={saving} onChange={(event) => { setLogin(event.target.value); setNotice(undefined); }} />
        {typed && preferences && <span className="flowcheck-config-hint">{currentlyOff ? "Currently off." : "Currently the default."}</span>}
      </div>
      <div className="flowcheck-config-actions">
        <button type="button" className="button secondary" disabled={saving} onClick={() => choose("default")}>Default</button>
        <button type="button" className="button secondary" disabled={saving} onClick={() => choose("off")}>Off</button>
      </div>
      {loadError && (
        <div className="flowcheck-config-state">
          <p className="message error-message" role="alert">{loadError}</p>
          <button type="button" className="button secondary" onClick={() => setReloads((count) => count + 1)}>Try again</button>
        </div>
      )}
      {!preferences && !loadError && <p className="subtle" role="status">Loading who has turned Flowcheck off…</p>}
      {preferences && preferences.length === 0 && <p className="flowcheck-config-hint">Nobody has turned Flowcheck off for their pull requests.</p>}
      {preferences && preferences.length > 0 && (
        <>
          <h4>Turned off</h4>
          <ul className="flowcheck-config-author-list">
            {preferences.map((preference) => (
              <li key={preference.login}>
                <span>{preference.login}</span>
                <button type="button" className="button secondary" aria-label={`Use the default for ${preference.login}`} disabled={saving} onClick={() => void apply(preference.login, "default")}>Use default</button>
              </li>
            ))}
          </ul>
        </>
      )}
      {notice && <p className={notice.tone === "error" ? "message error-message" : "message success-message"} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</p>}
    </section>
  );
}
