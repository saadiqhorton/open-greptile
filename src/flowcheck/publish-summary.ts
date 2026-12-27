import type { Artifact, FlowResult, FlowcheckRun } from './types.ts';

export const FLOWCHECK_COMMENT_MARKER = '<!-- open-greptile:flowcheck -->';

/** Hidden per-run ownership line. The first Flowcheck comment on a pull request carries it. */
const OWNERSHIP_PATTERN = /^<!-- open-greptile:flowcheck-run:(\d+)-([A-Za-z0-9_.:-]{1,100}) -->$/m;

const MAX_COMMENT_LENGTH = 60000;
const MAX_CELL_LENGTH = 200;
const TRUNCATED_NOTE = '\n\n_Flowcheck output was truncated to fit the comment size limit._';

/**
 * The one vocabulary for every reason a run records, shared by the pull-request comment and the
 * check run so a deliberate skip is never reported as a failure. A reason that is not listed here
 * is a code this build does not know, and each caller says so in its own words.
 */
const REASON_WORDS: Record<string, string> = {
  no_config: 'this repository has no .opengreptile/flowcheck.json',
  disabled_in_settings: 'Flowcheck is turned off for this repository in Settings',
  disabled: 'this repository turns Flowcheck off in .opengreptile/flowcheck.json',
  cancelled: 'the review was cancelled',
  no_flows: 'no flows matched this change',
  invalid_config: 'the Flowcheck settings for this repository are not valid',
  sandbox_unavailable: 'the sandbox image could not be prepared on the worker',
  setup_failed: 'the sandbox setup failed',
  timeout: 'the run timed out',
  no_environment: 'no Flowcheck environment is configured for this repository',
  nothing_to_test: 'no changed behavior matched a journey',
  awaiting_approval: 'the journeys it would run are waiting for approval',
  author_opted_out: 'the pull request author turned Flowcheck off',
  event_not_selected: 'this pull request event does not start Flowcheck',
  no_rule_matched: 'no Flowcheck rule matched this change',
  incomplete: 'the run did not finish every journey',
  pull_resolution_failed: 'the pull request could not be resolved',
  stale_revision: 'the pull request received newer commits before the run finished',
  worker_restarted: 'the worker restarted before the run finished',
  repository_not_installed: 'the GitHub App is not installed on this repository',
  internal: 'an internal error occurred',
};

/** The words for a recorded reason, or undefined when this build does not know that reason. */
export function reasonWords(reason: string | undefined): string | undefined {
  return reason === undefined ? undefined : REASON_WORDS[reason];
}

/**
 * The hidden identity of the run that last wrote a comment. A run id alone is not enough: two
 * runs can share a start instant, so the stamp pairs the start time with the id to give every
 * publication a total order and to let a publisher recognise its own work exactly.
 */
export function flowcheckOwnershipMarker(run: { id: string; startedAt: number }): string {
  const id = run.id.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 100) || 'run';
  const startedAt = Number.isFinite(run.startedAt) ? Math.max(0, Math.trunc(run.startedAt)) : 0;
  return `<!-- open-greptile:flowcheck-run:${startedAt}-${id} -->`;
}

/** The run that owns a comment body, when the body carries a readable ownership line. */
export function readFlowcheckOwnership(body: string): { startedAt: number; id: string } | undefined {
  const match = OWNERSHIP_PATTERN.exec(body);
  if (!match) return undefined;
  return { startedAt: Number(match[1]), id: match[2] };
}

const CELL_ESCAPES = new Map<string, string>([
  ['|', '\\|'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['`', '\\`'],
  ['[', '\\['],
  [']', '\\]'],
]);

const RESULT_LABELS: Record<FlowResult['status'], string> = {
  passed: 'Passed',
  failed: 'Failed',
  error: 'Error',
  skipped: 'Skipped',
};

function summarise(run: FlowcheckRun): string {
  switch (run.status) {
    case 'passed':
      return run.results?.flows.some((flow) => flow.status === 'passed' || flow.status === 'failed')
        ? `All ${run.flowCount} flows passed.`
        : 'No flows tested. This is not a pass.';
    case 'failed':
      return `${run.failedCount} of ${run.flowCount} flows failed.`;
    case 'error':
      return `Flowcheck could not run: ${reasonWords(run.reason) ?? 'this build does not recognise the reason it recorded'}.`;
    case 'skipped':
      return `Flowcheck skipped this pull request: ${reasonWords(run.reason) ?? 'this build does not recognise the reason it recorded'}.`;
    case 'running':
      return run.progress
        ? `Flowcheck is running: ${run.progress.done} of ${run.progress.total} flows done.${run.progress.current ? ` Now testing: ${progressText(run.progress.current)}.` : ''}`
        : 'Flowcheck is running.';
  }
}

function progressText(text: string): string {
  return Array.from(text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim())
    .slice(0, MAX_CELL_LENGTH).join('')
    .replaceAll('@', '@\u200b').replace(/[!-\/:-?\[-`{-~]/g, '\\$&');
}

/**
 * Escapes one table cell. Newlines become spaces, `@` gains a zero-width space so no cell text can
 * mention an account, and the result is capped at MAX_CELL_LENGTH.
 */
function cell(text: string): string {
  const flat = text.replace(/\r\n|\r|\n/g, ' ').replaceAll('@', '@\u200b');
  let out = '';
  for (const ch of flat) {
    const token = CELL_ESCAPES.get(ch) ?? ch;
    if (out.length + token.length > MAX_CELL_LENGTH - 1) {
      return `${out}…`;
    }
    out += token;
  }
  return out;
}

function flowRow(flow: FlowResult, artifacts: Record<string, Artifact[]>, reviewUrl?: string): string {
  const names = (artifacts[flow.flowId] ?? []).map((artifact) => artifact.name);
  const evidence = names.length > 0 ? names.join(', ') : 'none';
  const link = reviewUrl ? ` ${flowDashboardLink(reviewUrl, flow.flowId)}` : '';
  return `| ${cell(flow.title || flow.flowId)}${link} | ${RESULT_LABELS[flow.status]} | ${flow.attempts.length} | ${cell(evidence)} |`;
}

/** Links to one flow on the review's Flowcheck tab. URLSearchParams encodes the id, so odd ids stay inside the link. */
function flowDashboardLink(reviewUrl: string, flowId: string): string {
  const url = new URL(reviewUrl);
  url.searchParams.set('flow', flowId);
  const encoded = url.toString().replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `[▶](${encoded})`;
}

function dashboardLink(url: string): string {
  const encoded = new URL(url).toString().replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `[Open this run in the Flowcheck dashboard](${encoded})`;
}

export function truncate(body: string): string {
  if (body.length <= MAX_COMMENT_LENGTH) {
    return body;
  }
  let cut = body.slice(0, MAX_COMMENT_LENGTH - TRUNCATED_NOTE.length);
  const lastBreak = cut.lastIndexOf('\n');
  if (lastBreak > FLOWCHECK_COMMENT_MARKER.length) {
    cut = cut.slice(0, lastBreak);
  }
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut + TRUNCATED_NOTE;
}

export function renderFlowcheckComment(input: {
  run: FlowcheckRun;
  artifacts: Record<string, Artifact[]>;
  dashboardUrl?: string;
  /** The review's dashboard URL. When present, each scripted flow row links to that flow on the pull request's Flowcheck tab. */
  reviewUrl?: string;
  /** The run whose progress this body states, so a later publisher can tell whose comment it is. */
  ownership?: { id: string; startedAt: number };
  /** Journey outcomes replace the scripted-only summary when a journey report is present. */
  summary?: string;
  /** Additional report sections, capped together with the table rather than independently. */
  sections?: string;
}): string {
  const lines = [
    FLOWCHECK_COMMENT_MARKER,
    ...(input.ownership ? [flowcheckOwnershipMarker(input.ownership)] : []),
    '',
    '## Flowcheck',
    '',
    input.summary && input.run.status !== 'running'
      ? (input.run.status === 'failed' || input.run.status === 'skipped' || input.run.status === 'error'
        ? `${summarise(input.run)}\n\n${input.summary}`
        : input.summary)
      : summarise(input.run),
  ];

  const flows = input.run.results?.flows ?? [];
  if (flows.length > 0) {
    lines.push(
      '',
      '| Flow | Result | Attempts | Evidence |',
      '| --- | --- | --- | --- |',
      ...flows.map((flow) => flowRow(flow, input.artifacts, input.reviewUrl)),
    );
  }

  if (input.sections) lines.push('', input.sections);

  if (input.dashboardUrl) {
    lines.push('', dashboardLink(input.dashboardUrl));
  }

  return truncate(`${lines.join('\n')}\n`);
}
