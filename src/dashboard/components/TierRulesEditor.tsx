import { maxTierRules } from "../../review/tier-contract";
import type { TierCondition, TierRule, TierRuleTier } from "../../review/tier-contract";

export type TierConditionKind = TierCondition["type"];

/** One condition as the form edits it. `value` is a comma list for labels and branches, or a file count. */
export interface TierConditionDraft {
  kind: TierConditionKind;
  value: string;
}

/** One tier rule as the form edits it. Every condition must match; the first matching rule sets the tier. */
export interface TierRuleDraft {
  tier: TierRuleTier;
  conditions: TierConditionDraft[];
}

const conditionKinds: Array<{ kind: TierConditionKind; label: string; placeholder: string }> = [
  { kind: "label", label: "Label includes", placeholder: "bug, urgent" },
  { kind: "targetBranch", label: "Target branch includes", placeholder: "main, release/*" },
  { kind: "filesChanged", label: "Files changed more than", placeholder: "30" },
];
const tierOptions: Array<{ tier: TierRuleTier; label: string }> = [
  { tier: "BASE", label: "Base" },
  { tier: "PLUS", label: "Plus" },
  { tier: "APEX", label: "Apex" },
  { tier: "AUTO", label: "Auto" },
];

function moveAt<T>(items: T[], index: number, delta: number): T[] {
  const target = index + delta;
  if (target < 0 || target >= items.length) return items;
  const moved = [...items];
  [moved[index], moved[target]] = [moved[target], moved[index]];
  return moved;
}

/** Saved tier rules as form entries. */
export function tierRuleDrafts(rules: TierRule[] | undefined): TierRuleDraft[] {
  return (rules ?? []).map((rule) => ({
    tier: rule.tier,
    conditions: rule.conditions.map((condition): TierConditionDraft => condition.type === "filesChanged"
      ? { kind: "filesChanged", value: String(condition.moreThan) }
      : { kind: condition.type, value: condition.includes.join(", ") }),
  }));
}

/** The tier rules a draft saves. `rules` is `undefined` when the list is empty, which clears the setting. */
export function tierRulesFromDrafts(drafts: TierRuleDraft[]): { rules?: TierRule[]; error?: string } {
  if (drafts.length > maxTierRules) return { error: `A review can have at most ${maxTierRules} tier rules.` };
  const rules: TierRule[] = [];
  for (const [ruleIndex, draft] of drafts.entries()) {
    if (draft.conditions.length === 0) return { error: `Tier rule ${ruleIndex + 1} needs at least one condition. Add a condition or remove the rule.` };
    const conditions: TierCondition[] = [];
    for (const [conditionIndex, condition] of draft.conditions.entries()) {
      const where = `Tier rule ${ruleIndex + 1}, condition ${conditionIndex + 1}`;
      if (condition.kind === "filesChanged") {
        const text = condition.value.trim();
        if (!/^\d+$/.test(text)) return { error: `${where} needs a whole number of files, 0 or more.` };
        conditions.push({ type: "filesChanged", moreThan: Number(text) });
        continue;
      }
      const includes = condition.value.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
      if (includes.length === 0) return { error: `${where} needs at least one value. Add a value or remove the condition.` };
      conditions.push({ type: condition.kind, includes });
    }
    rules.push({ conditions, tier: draft.tier });
  }
  return rules.length ? { rules } : {};
}

export function TierRulesEditor({ idPrefix, rules, onChange, disabled = false }: {
  idPrefix: string;
  rules: TierRuleDraft[];
  onChange: (rules: TierRuleDraft[]) => void;
  disabled?: boolean;
}) {
  const id = (name: string) => `${idPrefix}-${name}`;
  const patchRule = (index: number, change: Partial<TierRuleDraft>) => onChange(rules.map((rule, position) => position === index ? { ...rule, ...change } : rule));
  const patchCondition = (ruleIndex: number, conditionIndex: number, change: Partial<TierConditionDraft>) => {
    const conditions = rules[ruleIndex].conditions.map((condition, position) => position === conditionIndex ? { ...condition, ...change } : condition);
    patchRule(ruleIndex, { conditions });
  };

  return (
    <fieldset className="flowcheck-settings rules-editor" disabled={disabled}>
      <legend>Tier rules</legend>
      <p className="flowcheck-settings-hint publication-hint" id={id("hint")}>Rules run top to bottom. The first rule whose conditions all match sets the tier for the pull request. An empty list inherits the tier rules from the layer above.</p>
      <p className="flowcheck-settings-hint publication-hint" id={id("count")}>{rules.length}/{maxTierRules} tier rules</p>
      {rules.map((rule, index) => (
        <fieldset className="rules-item" key={index}>
          <legend>Tier rule {index + 1}</legend>
          <label>Rule tier
            <select value={rule.tier} onChange={(event) => patchRule(index, { tier: event.target.value as TierRuleTier })}>
              {tierOptions.map((option) => <option key={option.tier} value={option.tier}>{option.label}</option>)}
            </select>
          </label>
          {rule.conditions.map((condition, conditionIndex) => (
            <fieldset className="rules-item" key={conditionIndex}>
              <legend>Condition {conditionIndex + 1}</legend>
              <label>Condition kind
                <select value={condition.kind} onChange={(event) => patchCondition(index, conditionIndex, { kind: event.target.value as TierConditionKind, value: "" })}>
                  {conditionKinds.map((item) => <option key={item.kind} value={item.kind}>{item.label}</option>)}
                </select>
              </label>
              <label>Condition value
                <input
                  type={condition.kind === "filesChanged" ? "number" : "text"}
                  min={condition.kind === "filesChanged" ? 0 : undefined}
                  step={condition.kind === "filesChanged" ? 1 : undefined}
                  placeholder={conditionKinds.find((item) => item.kind === condition.kind)?.placeholder}
                  value={condition.value}
                  onChange={(event) => patchCondition(index, conditionIndex, { value: event.target.value })}
                />
              </label>
              <div className="rules-item-actions">
                <button className="button secondary" type="button" onClick={() => patchRule(index, { conditions: rule.conditions.filter((_, position) => position !== conditionIndex) })}>Remove condition {conditionIndex + 1} from tier rule {index + 1}</button>
              </div>
            </fieldset>
          ))}
          <div className="rules-editor-actions">
            <button className="button secondary" type="button" onClick={() => patchRule(index, { conditions: [...rule.conditions, { kind: "label", value: "" }] })}>Add condition to tier rule {index + 1}</button>
          </div>
          <div className="rules-item-actions">
            <button className="button secondary" type="button" disabled={index === 0} onClick={() => onChange(moveAt(rules, index, -1))}>Move tier rule {index + 1} up</button>
            <button className="button secondary" type="button" disabled={index === rules.length - 1} onClick={() => onChange(moveAt(rules, index, 1))}>Move tier rule {index + 1} down</button>
            <button className="button secondary" type="button" onClick={() => onChange(rules.filter((_, position) => position !== index))}>Remove tier rule {index + 1}</button>
          </div>
        </fieldset>
      ))}
      <div className="rules-editor-actions">
        <button className="button secondary" type="button" disabled={rules.length >= maxTierRules} onClick={() => onChange([...rules, { tier: "BASE", conditions: [{ kind: "label", value: "" }] }])}>Add tier rule</button>
      </div>
    </fieldset>
  );
}
