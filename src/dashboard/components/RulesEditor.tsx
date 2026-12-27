/** One rule as the form edits it. Empty strings mean "not set"; `scope` holds one glob per line. */
export interface RuleDraft {
  id: string;
  text: string;
  scope: string;
  severity: "" | "low" | "medium" | "high";
  enabled: boolean;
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
