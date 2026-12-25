import type { Artifact, FlowResult, FlowcheckRun } from './types.ts';

export const FLOWCHECK_COMMENT_MARKER = '<!-- open-greptile:flowcheck -->';

const MAX_COMMENT_LENGTH = 60000;
const MAX_CELL_LENGTH = 200;
const TRUNCATED_NOTE = '\n\n_Flowcheck output was truncated to fit the comment size limit._';

const REASON_WORDS = new Map<string, string>([
  ['no_config', 'this repository has no .greptile/flowcheck.json'],
  ['disabled_in_settings', 'Flowcheck is turned off for this repository in Settings'],
  ['disabled', 'this repository turns Flowcheck off in .greptile/flowcheck.json'],
  ['cancelled', 'the review was cancelled'],
  ['no_flows', 'no flows matched this change'],
  ['invalid_config', 'the Flowcheck settings for this repository are not valid'],
  ['sandbox_unavailable', 'the sandbox image could not be prepared on the worker'],
  ['setup_failed', 'the sandbox setup failed'],
  ['timeout', 'the run timed out'],
]);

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

function reasonWords(reason: string | undefined): string {
  return (reason !== undefined ? REASON_WORDS.get(reason) : undefined) ?? 'an internal error occurred';
}

function summarise(run: FlowcheckRun): string {
  switch (run.status) {
    case 'passed':
      return `All ${run.flowCount} flows passed.`;
    case 'failed':
      return `${run.failedCount} of ${run.flowCount} flows failed.`;
    case 'error':
      return `Flowcheck could not run: ${reasonWords(run.reason)}.`;
    case 'skipped':
      return `Flowcheck skipped this pull request: ${reasonWords(run.reason)}.`;
    case 'running':
      return 'Flowcheck is running.';
  }
}

/** Escapes one table cell. Newlines become spaces, and the result is capped at MAX_CELL_LENGTH. */
function cell(text: string): string {
  const flat = text.replace(/\r\n|\r|\n/g, ' ');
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

function flowRow(flow: FlowResult, artifacts: Record<string, Artifact[]>): string {
  const names = (artifacts[flow.flowId] ?? []).map((artifact) => artifact.name);
  const evidence = names.length > 0 ? names.join(', ') : 'none';
  return `| ${cell(flow.title || flow.flowId)} | ${RESULT_LABELS[flow.status]} | ${flow.attempts.length} | ${cell(evidence)} |`;
}

function dashboardLink(url: string): string {
  const encoded = encodeURI(url).replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `[Open this run in the Flowcheck dashboard](${encoded})`;
}

function truncate(body: string): string {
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
}): string {
  const lines = [FLOWCHECK_COMMENT_MARKER, '', '## Flowcheck', '', summarise(input.run)];

  const flows = input.run.results?.flows ?? [];
  if (flows.length > 0) {
    lines.push(
      '',
      '| Flow | Result | Attempts | Evidence |',
      '| --- | --- | --- | --- |',
      ...flows.map((flow) => flowRow(flow, input.artifacts)),
    );
  }

  if (input.dashboardUrl) {
    lines.push('', dashboardLink(input.dashboardUrl));
  }

  return truncate(`${lines.join('\n')}\n`);
}
