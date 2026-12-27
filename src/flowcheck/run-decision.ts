import { globMatch } from '../review/filters.ts';
import type { RunEvent, RunRule, RunSettings } from './types.ts';

export type AuthorPreference = 'default' | 'off';

export interface RunDecisionInput {
  settings: RunSettings;
  trigger: 'event' | 'comment' | 'dashboard' | 'simulation';
  event?: RunEvent;
  pullRequest: { baseBranch: string; labels: string[]; author: string; changedFiles: string[] };
  authorPreference: AuthorPreference;
}

export type RunDecision =
  | { run: true; matchedRule?: string }
  | { run: false; reason: 'disabled' | 'author_opted_out' | 'event_not_selected' | 'no_rule_matched' };

function ruleMatches(rule: RunRule, pullRequest: RunDecisionInput['pullRequest']): boolean {
  const conditions: boolean[] = [];

  if (rule.branches.length > 0) {
    conditions.push(rule.branches.some((glob) => globMatch(glob, pullRequest.baseBranch)));
  }
  if (rule.labels.length > 0) {
    const labels = new Set(pullRequest.labels.map((label) => label.toLowerCase()));
    conditions.push(rule.labels.some((label) => labels.has(label.toLowerCase())));
  }
  if (rule.authors.length > 0) {
    const author = pullRequest.author.toLowerCase();
    conditions.push(rule.authors.some((login) => login.toLowerCase() === author));
  }
  if (rule.paths.length > 0) {
    conditions.push(
      pullRequest.changedFiles.some((file) => rule.paths.some((glob) => globMatch(glob, file))),
    );
  }

  return conditions.length > 0 && conditions.every(Boolean);
}

/**
 * Decides whether a Flowcheck run starts. Only an 'event' trigger is checked against the
 * selected events and the run rules. A comment or a dashboard or simulation trigger starts a run
 * whatever the rules say, unless the author opted out (which refuses only 'event' and 'comment').
 */
export function decideRun(input: RunDecisionInput): RunDecision {
  const { settings, trigger, event, pullRequest, authorPreference } = input;

  if (!settings.enabled) return { run: false, reason: 'disabled' };

  if (authorPreference === 'off' && (trigger === 'event' || trigger === 'comment')) {
    return { run: false, reason: 'author_opted_out' };
  }

  if (trigger !== 'event') return { run: true };

  if (event === undefined || !settings.events.includes(event)) {
    return { run: false, reason: 'event_not_selected' };
  }

  if (settings.when === 'always') return { run: true };

  const rule = settings.rules.find((candidate) => ruleMatches(candidate, pullRequest));
  if (!rule) return { run: false, reason: 'no_rule_matched' };
  return { run: true, matchedRule: rule.id };
}
