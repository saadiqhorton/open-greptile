/** One rule as the form edits it. Empty strings mean "not set"; `scope` holds one glob per line. */
export interface RuleDraft {
  id: string;
  text: string;
  scope: string;
  severity: "" | "low" | "medium" | "high";
  enabled: boolean;
  /** Set through the API; the form does not edit it but must not drop it on save (CFG-20). */
  enforced?: boolean;
}

export const ruleLimit = 64;
export const ruleTextLimit = 2000;

export function RulesEditor({ idPrefix, rules, disabledRules, onRulesChange, onDisabledRulesChange, disabled = false }: {
  idPrefix: string;
  rules: RuleDraft[];
  disabledRules: string;
  onRulesChange: (rules: RuleDraft[]) => void;
  onDisabledRulesChange: (text: string) => void;
  disabled?: boolean;
}) {
  const id = (name: string) => `${idPrefix}-${name}`;
  const patch = (index: number, change: Partial<RuleDraft>) => onRulesChange(rules.map((rule, position) => position === index ? { ...rule, ...change } : rule));

  return (
    <fieldset className="flowcheck-settings rules-editor" disabled={disabled}>
      <legend>Rules</legend>
      <p className="flowcheck-settings-hint publication-hint" id={id("rules-hint")}>Each rule is an instruction for the reviewer. A rule with no scope applies to every file. Set an id so a child config can disable the rule.</p>
      {rules.map((rule, index) => (
        <fieldset className="rules-item" key={index}>
          <legend>Rule {index + 1}</legend>
          <label>Rule id
            <input value={rule.id} placeholder="Optional" onChange={(event) => patch(index, { id: event.target.value })} />
          </label>
          <label>Rule severity
            <select value={rule.severity} onChange={(event) => patch(index, { severity: event.target.value as RuleDraft["severity"] })}>
              <option value="">Default</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </label>
          <label className="review-settings-wide">Rule text
            <textarea rows={2} maxLength={ruleTextLimit} value={rule.text} onChange={(event) => patch(index, { text: event.target.value })} />
          </label>
          <label className="review-settings-wide">Rule scope
            <textarea rows={2} placeholder="**/*.ts" aria-describedby={id("scope-hint")} value={rule.scope} onChange={(event) => patch(index, { scope: event.target.value })} />
          </label>
          <label className="flowcheck-toggle">
            <input type="checkbox" checked={rule.enabled} onChange={(event) => patch(index, { enabled: event.target.checked })} />
            Rule enabled
          </label>
          <div className="rules-item-actions">
            <button className="button secondary" type="button" onClick={() => onRulesChange(rules.filter((_, position) => position !== index))}>Remove rule {index + 1}</button>
          </div>
        </fieldset>
      ))}
      <div className="rules-editor-actions">
        <button className="button secondary" type="button" disabled={rules.length >= ruleLimit} onClick={() => onRulesChange([...rules, { id: "", text: "", scope: "", severity: "", enabled: true }])}>Add rule</button>
      </div>
      <p className="flowcheck-settings-hint publication-hint" id={id("scope-hint")}>One glob per line, relative to the .opengreptile/ directory. An empty scope applies to every file. Severity Default applies no severity filter.</p>
      <label className="review-settings-wide">Disabled rule ids
        <textarea rows={2} aria-describedby={id("disabled-hint")} value={disabledRules} onChange={(event) => onDisabledRulesChange(event.target.value)} />
      </label>
      <p className="flowcheck-settings-hint publication-hint" id={id("disabled-hint")}>One rule id per line. A disabled rule is not sent to the reviewer.</p>
    </fieldset>
  );
}

/** The customContext entries as the form edits them. `scope` holds one glob per line; empty means every file. */
export interface CustomContextDraft {
  rules: Array<{ text: string; scope: string }>;
  files: Array<{ path: string; description: string; scope: string }>;
  other: Array<{ content: string; scope: string }>;
}

export const customContextLimit = 64;
/** The byte cap on each customContext rule or entry (RULE-18). */
export const customContextTextLimit = 102_400;

function replaceAt<T>(items: T[], index: number, change: Partial<T>): T[] {
  return items.map((item, position) => position === index ? { ...item, ...change } : item);
}

function removeAt<T>(items: T[], index: number): T[] {
  return items.filter((_, position) => position !== index);
}

export function CustomContextEditor({ idPrefix, draft, onChange, disabled = false }: {
  idPrefix: string;
  draft: CustomContextDraft;
  onChange: (draft: CustomContextDraft) => void;
  disabled?: boolean;
}) {
  const id = (name: string) => `${idPrefix}-${name}`;
  const scopeField = (label: string, value: string, change: (scope: string) => void) => (
    <label className="review-settings-wide">{label}
      <textarea rows={2} placeholder="**/*.ts" aria-describedby={id("scope-hint")} value={value} onChange={(event) => change(event.target.value)} />
    </label>
  );

  return (
    <fieldset className="flowcheck-settings rules-editor" disabled={disabled}>
      <legend>Custom context</legend>
      <p className="flowcheck-settings-hint publication-hint" id={id("hint")}>Reviewer knowledge: standards, documentation files and background for the reviewer. An empty scope applies to every file.</p>
      {draft.rules.map((item, index) => (
        <fieldset className="rules-item" key={`rule-${index}`}>
          <legend>Context rule {index + 1}</legend>
          <label className="review-settings-wide">Context rule text
            <textarea rows={3} maxLength={customContextTextLimit} value={item.text} onChange={(event) => onChange({ ...draft, rules: replaceAt(draft.rules, index, { text: event.target.value }) })} />
          </label>
          {scopeField("Context rule scope", item.scope, (scope) => onChange({ ...draft, rules: replaceAt(draft.rules, index, { scope }) }))}
          <div className="rules-item-actions">
            <button className="button secondary" type="button" onClick={() => onChange({ ...draft, rules: removeAt(draft.rules, index) })}>Remove context rule {index + 1}</button>
          </div>
        </fieldset>
      ))}
      <div className="rules-editor-actions">
        <button className="button secondary" type="button" disabled={draft.rules.length >= customContextLimit} onClick={() => onChange({ ...draft, rules: [...draft.rules, { text: "", scope: "" }] })}>Add context rule</button>
      </div>
      {draft.files.map((item, index) => (
        <fieldset className="rules-item" key={`file-${index}`}>
          <legend>Context file {index + 1}</legend>
          <label className="review-settings-wide">Context file path
            <input value={item.path} placeholder="docs/style-guide.md" onChange={(event) => onChange({ ...draft, files: replaceAt(draft.files, index, { path: event.target.value }) })} />
          </label>
          <label className="review-settings-wide">Context file description
            <input value={item.description} maxLength={600} onChange={(event) => onChange({ ...draft, files: replaceAt(draft.files, index, { description: event.target.value }) })} />
          </label>
          {scopeField("Context file scope", item.scope, (scope) => onChange({ ...draft, files: replaceAt(draft.files, index, { scope }) }))}
          <div className="rules-item-actions">
            <button className="button secondary" type="button" onClick={() => onChange({ ...draft, files: removeAt(draft.files, index) })}>Remove context file {index + 1}</button>
          </div>
        </fieldset>
      ))}
      <div className="rules-editor-actions">
        <button className="button secondary" type="button" disabled={draft.files.length >= customContextLimit} onClick={() => onChange({ ...draft, files: [...draft.files, { path: "", description: "", scope: "" }] })}>Add context file</button>
      </div>
      {draft.other.map((item, index) => (
        <fieldset className="rules-item" key={`other-${index}`}>
          <legend>Context entry {index + 1}</legend>
          <label className="review-settings-wide">Context text
            <textarea rows={3} maxLength={customContextTextLimit} value={item.content} onChange={(event) => onChange({ ...draft, other: replaceAt(draft.other, index, { content: event.target.value }) })} />
          </label>
          {scopeField("Context scope", item.scope, (scope) => onChange({ ...draft, other: replaceAt(draft.other, index, { scope }) }))}
          <div className="rules-item-actions">
            <button className="button secondary" type="button" onClick={() => onChange({ ...draft, other: removeAt(draft.other, index) })}>Remove context entry {index + 1}</button>
          </div>
        </fieldset>
      ))}
      <div className="rules-editor-actions">
        <button className="button secondary" type="button" disabled={draft.other.length >= customContextLimit} onClick={() => onChange({ ...draft, other: [...draft.other, { content: "", scope: "" }] })}>Add context entry</button>
      </div>
      <p className="flowcheck-settings-hint publication-hint" id={id("scope-hint")}>One glob per line, relative to the directory holding the config file. An empty scope applies to every file.</p>
    </fieldset>
  );
}
