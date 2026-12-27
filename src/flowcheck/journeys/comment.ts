import { FLOWCHECK_COMMENT_MARKER, truncate } from '../publish-summary.ts';
import type { JourneyReport, JourneyResult } from '../types.ts';

export interface JourneyCommentInput {
  report?: JourneyReport;
  phase: 'running' | 'finished' | 'skipped';
  progress?: { done: number; total: number; current?: string };
  skipReason?: string;
  links: {
    environment?: string;
    journey?: (journeyId: string, step?: number, check?: number) => string | undefined;
    edit?: (journeyId: string) => string | undefined;
  };
}

const MAX_TITLE_LENGTH = 200;
const MAX_TEXT_LENGTH = 500;
const ASCII_PUNCTUATION = /[!-\/:-?\[-`{-~]/g;

function inline(value: string | undefined, max: number, fallback = ''): string {
  const chars = Array.from((value ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim());
  if (chars.length === 0) {
    return fallback;
  }
  const clipped = chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
  return clipped.replaceAll('@', '@\u200b').replace(ASCII_PUNCTUATION, '\\$&');
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function linkTo(text: string, url: string | undefined): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
    return `[${text}](${parsed.toString().replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
  } catch {
    return '';
  }
}

function withSuffix(head: string, suffix: string): string {
  return suffix ? `${head} - ${suffix}` : head;
}

function hasTestedCheck(journey: JourneyResult): boolean {
  return journey.steps.some((step) =>
    step.checks.some((check) => check.status === 'passed' || check.status === 'failed'),
  );
}

function testingIncomplete(journey: JourneyResult): boolean {
  return journey.steps.some((step) =>
    step.checks.some((check) => check.status === 'blocked' || check.status === 'not_attempted'),
  );
}

function journeyLabel(journey: JourneyResult): string {
  switch (journey.status) {
    case 'passed':
      return 'Pass';
    case 'incomplete':
      return 'Incomplete';
    case 'failed':
      return testingIncomplete(journey) ? 'Fail (testing incomplete)' : 'Fail';
  }
}

function summaryText(report: JourneyReport): string {
  const blockers = report.blockers.length === 0 ? 'no blockers' : count(report.blockers.length, 'blocker', 'blockers');
  const tested = report.journeys.filter(hasTestedCheck).length;
  if (tested === 0) {
    return `No flows tested. This is not a pass. Faced ${blockers}. See Blockers below.`;
  }
  const issues = report.findings.length === 0 ? 'no issues' : count(report.findings.length, 'issue', 'issues');
  return `Tested ${count(tested, 'flow', 'flows')}, found ${issues}. Faced ${blockers}.`;
}

function attemptsText(report: JourneyReport): string | undefined {
  if (report.attempts <= 1) {
    return undefined;
  }
  const reason = inline(report.retryReason, MAX_TEXT_LENGTH, 'not recorded');
  return `Took ${count(report.attempts, 'attempt', 'attempts')}. Retry reason: ${reason}.`;
}

function findingsBlock(report: JourneyReport, input: JourneyCommentInput): string | undefined {
  if (report.findings.length === 0) {
    return undefined;
  }
  const items = report.findings.map((finding) => {
    const title = inline(finding.title, MAX_TITLE_LENGTH, 'Untitled finding');
    const play = linkTo('Play', input.links.journey?.(finding.journeyId, finding.step, finding.check));
    const detail = inline(finding.detail, MAX_TEXT_LENGTH, 'no detail recorded');
    return withSuffix(`- [${finding.severity}] ${title} — ${detail}`, play);
  });
  return ['### Findings', items.join('\n')].join('\n\n');
}

function blockersBlock(report: JourneyReport, input: JourneyCommentInput): string | undefined {
  if (report.blockers.length === 0 && report.journeys.some(hasTestedCheck)) {
    return undefined;
  }
  const items = report.blockers.length > 0
    ? report.blockers.map((blocker) => `- ${inline(blocker.message, MAX_TEXT_LENGTH, 'Blocked')}`)
    : ['- No checks completed; no blocker detail was recorded.'];
  const environment = linkTo('configure your Flowcheck environment', input.links.environment);
  const unblock = `To unblock, ${environment || 'configure your Flowcheck environment'}.`;
  return ['### Blockers', items.join('\n'), unblock].join('\n\n');
}

function testedBlock(report: JourneyReport, input: JourneyCommentInput): string | undefined {
  const order = ['passed', 'failed', 'incomplete'] as const;
  const sorted = order.flatMap((status) =>
    report.journeys.filter((journey) => journey.status === status && hasTestedCheck(journey)),
  );
  if (sorted.length === 0) {
    return undefined;
  }
  const items = sorted.map((journey) => {
    const title = inline(journey.title, MAX_TITLE_LENGTH, 'Untitled flow');
    const view = linkTo(
      journey.video ? `recording: ${inline(journey.video, MAX_TITLE_LENGTH, 'video')}` : 'View flow',
      input.links.journey?.(journey.journeyId),
    );
    const problem = journey.problem ? ` — ${inline(journey.problem, MAX_TEXT_LENGTH)}` : '';
    return withSuffix(`- **${journeyLabel(journey)}**: ${title}${problem}`, view);
  });
  return ['### What we tested', items.join('\n')].join('\n\n');
}

/** Keep recordings reachable even when no check completed, without calling those flows tested. */
function untestedRecordingsBlock(report: JourneyReport, input: JourneyCommentInput): string | undefined {
  const items = report.journeys.filter((journey) => !hasTestedCheck(journey) && journey.video)
    .map((journey) => linkTo(
      `recording: ${inline(journey.video, MAX_TITLE_LENGTH, 'video')}`,
      input.links.journey?.(journey.journeyId),
    )).filter(Boolean);
  return items.length ? ['### Recordings', items.map((item) => `- ${item}`).join('\n')].join('\n\n') : undefined;
}

function customProblemsBlock(report: JourneyReport, input: JourneyCommentInput): string | undefined {
  const journeys = report.journeys.filter((journey) => journey.origin === 'custom' && journey.problem);
  if (journeys.length === 0) {
    return undefined;
  }
  const items = journeys.map((journey) => {
    const title = inline(journey.title, MAX_TITLE_LENGTH, 'Untitled flow');
    const problem = inline(journey.problem, MAX_TEXT_LENGTH, 'No problem recorded');
    const edit = linkTo('Edit flow', input.links.edit?.(journey.journeyId));
    return withSuffix(`- ${title}: ${problem}`, edit);
  });
  return ['### Incomplete custom user flows', items.join('\n')].join('\n\n');
}

/** Uncapped content for the production publisher's single combined comment. */
export function journeyCommentContent(input: JourneyCommentInput): { summary: string; sections: string } {
  if (!input.report) {
    throw new TypeError('A finished Flowcheck comment needs a journey report.');
  }
  const report = input.report;
  const summary = [summaryText(report), attemptsText(report)].filter(Boolean).join('\n\n');
  const sections = [
    findingsBlock(report, input),
    blockersBlock(report, input),
    testedBlock(report, input),
    customProblemsBlock(report, input),
    untestedRecordingsBlock(report, input),
  ].filter((section): section is string => section !== undefined);
  return { summary, sections: sections.join('\n\n') };
}

function finishedBlocks(input: JourneyCommentInput): string[] {
  const { summary, sections } = journeyCommentContent(input);
  return [FLOWCHECK_COMMENT_MARKER, '## Flowcheck', summary, sections].filter(Boolean);
}

function runningBlocks(input: JourneyCommentInput): string[] {
  const progress = input.progress
    ? `Flowcheck is running: ${input.progress.done} of ${count(input.progress.total, 'flow', 'flows')} done.`
    : 'Flowcheck is running.';
  const current = inline(input.progress?.current, MAX_TITLE_LENGTH);
  const body = [progress, current ? `Now testing: ${current}.` : ''].filter(Boolean);
  return [FLOWCHECK_COMMENT_MARKER, ['## Flowcheck', ...body].join('\n\n')];
}

function skippedBlocks(input: JourneyCommentInput): string[] {
  const reason = inline(input.skipReason, MAX_TEXT_LENGTH);
  const text = reason
    ? `Flowcheck skipped this pull request, so nothing was tested. Reason: ${reason}.`
    : 'Flowcheck skipped this pull request, so nothing was tested.';
  return [FLOWCHECK_COMMENT_MARKER, ['## Flowcheck', text].join('\n\n')];
}

export function renderJourneyComment(input: JourneyCommentInput): string {
  const blocks =
    input.phase === 'running'
      ? runningBlocks(input)
      : input.phase === 'skipped'
        ? skippedBlocks(input)
        : finishedBlocks(input);
  return truncate(`${blocks.join('\n\n')}\n`);
}
