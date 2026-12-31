import { describe, expect, it } from 'vitest';
import type { RunRule, RunSettings } from './types.ts';
import { decideRun, type RunDecisionInput } from './run-decision.ts';

const rule = (partial: Partial<RunRule> & { id: string }): RunRule => ({
  name: partial.id,
  branches: [],
  labels: [],
  authors: [],
  paths: [],
  ...partial,
});

const settings = (partial: Partial<RunSettings> = {}): RunSettings => ({
  enabled: true,
  when: 'always',
  rules: [],
  events: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
  autoApprove: false,
  liveProgress: true,
  generatedFlows: 'approve',
  ...partial,
});

const pullRequest = {
  baseBranch: 'main',
  labels: ['Frontend'],
  author: 'Octocat',
  changedFiles: ['src/app/page.tsx', 'README.md'],
};

function input(partial: Partial<RunDecisionInput> = {}): RunDecisionInput {
  return {
    settings: settings(),
    trigger: 'event',
    event: 'opened',
    pullRequest,
    authorPreference: 'default',
    ...partial,
  };
}

describe('decideRun', () => {
  it('refuses every trigger when settings are disabled', () => {
    for (const trigger of ['event', 'comment', 'dashboard', 'simulation'] as const) {
      expect(decideRun(input({ trigger, settings: settings({ enabled: false }) }))).toEqual({
        run: false,
        reason: 'disabled',
      });
    }
  });

  it('refuses event and comment triggers for an author who opted out', () => {
    expect(decideRun(input({ authorPreference: 'off' }))).toEqual({ run: false, reason: 'author_opted_out' });
    expect(decideRun(input({ authorPreference: 'off', trigger: 'comment', event: undefined }))).toEqual({
      run: false,
      reason: 'author_opted_out',
    });
  });

  it('still runs dashboard and simulation triggers for an author who opted out', () => {
    expect(decideRun(input({ authorPreference: 'off', trigger: 'dashboard', event: undefined }))).toEqual({ run: true });
    expect(decideRun(input({ authorPreference: 'off', trigger: 'simulation', event: undefined }))).toEqual({ run: true });
  });

  it('refuses an event that is not selected', () => {
    const decision = decideRun(input({ settings: settings({ events: ['ready_for_review'] }), event: 'synchronize' }));
    expect(decision).toEqual({ run: false, reason: 'event_not_selected' });
  });

  it('refuses an event trigger with no event', () => {
    expect(decideRun(input({ event: undefined }))).toEqual({ run: false, reason: 'event_not_selected' });
  });

  it('runs an event trigger with no rules when the run is always on', () => {
    expect(decideRun(input())).toEqual({ run: true });
  });

  it('does not check selected events or rules for comment, dashboard or simulation triggers', () => {
    const sometimes = settings({ when: 'sometimes', events: [], rules: [] });
    expect(decideRun(input({ settings: sometimes, trigger: 'comment', event: undefined }))).toEqual({ run: true });
    expect(decideRun(input({ settings: sometimes, trigger: 'dashboard', event: undefined }))).toEqual({ run: true });
    expect(decideRun(input({ settings: sometimes, trigger: 'simulation', event: undefined }))).toEqual({ run: true });
  });

  it('refuses a sometimes event with no matching rule', () => {
    const decision = decideRun(input({ settings: settings({ when: 'sometimes', rules: [] }) }));
    expect(decision).toEqual({ run: false, reason: 'no_rule_matched' });
  });

  it('never matches an empty rule', () => {
    const decision = decideRun(input({ settings: settings({ when: 'sometimes', rules: [rule({ id: 'empty' })] }) }));
    expect(decision).toEqual({ run: false, reason: 'no_rule_matched' });
  });

  it('returns the id of the first matching rule', () => {
    const decision = decideRun(
      input({
        settings: settings({
          when: 'sometimes',
          rules: [rule({ id: 'docs', paths: ['docs/**'] }), rule({ id: 'main', branches: ['main'] })],
        }),
      }),
    );
    expect(decision).toEqual({ run: true, matchedRule: 'main' });
  });

  it('requires every non-empty condition list to match', () => {
    const sometimes = (r: RunRule) => settings({ when: 'sometimes', rules: [r] });
    expect(decideRun(input({ settings: sometimes(rule({ id: 'r', branches: ['main'], paths: ['docs/**'] })) })))
      .toEqual({ run: false, reason: 'no_rule_matched' });
    expect(decideRun(input({ settings: sometimes(rule({ id: 'r', branches: ['main'], paths: ['src/**'] })) })))
      .toEqual({ run: true, matchedRule: 'r' });
  });

  it('matches any entry within one condition list', () => {
    const decision = decideRun(
      input({ settings: settings({ when: 'sometimes', rules: [rule({ id: 'r', branches: ['release/*', 'main'] })] }) }),
    );
    expect(decision).toEqual({ run: true, matchedRule: 'r' });
  });

  it('matches labels and authors without case', () => {
    const labelRule = settings({ when: 'sometimes', rules: [rule({ id: 'l', labels: ['frontend'] })] });
    expect(decideRun(input({ settings: labelRule }))).toEqual({ run: true, matchedRule: 'l' });

    const authorRule = settings({ when: 'sometimes', rules: [rule({ id: 'a', authors: ['OCTOCAT'] })] });
    expect(decideRun(input({ settings: authorRule }))).toEqual({ run: true, matchedRule: 'a' });
  });

  it('matches branches case-sensitively', () => {
    const decision = decideRun(
      input({ settings: settings({ when: 'sometimes', rules: [rule({ id: 'b', branches: ['MAIN'] })] }) }),
    );
    expect(decision).toEqual({ run: false, reason: 'no_rule_matched' });
  });

  it('matches a path rule when any changed file matches', () => {
    const decision = decideRun(
      input({ settings: settings({ when: 'sometimes', rules: [rule({ id: 'p', paths: ['README.md'] })] }) }),
    );
    expect(decision).toEqual({ run: true, matchedRule: 'p' });
  });
});
