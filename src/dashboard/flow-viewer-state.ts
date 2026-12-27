import type { FlowcheckRun, JourneyResult } from '../flowcheck/types.ts';

/** `step` and `check` are 0-based here and 1-based in the URL. `flow` is a journey id. */
export interface FlowSelection {
  flow?: string;
  step?: number;
  check?: number;
}

export interface Chapter {
  step: number;
  /** Undefined when the step was never reached. */
  startMs?: number;
  /** Where the step begins and how much of the recording it covers, both from 0 to 1. */
  offset: number;
  length: number;
}

const statusRank: Record<JourneyResult['status'], number> = { failed: 0, incomplete: 1, passed: 2 };
const LAST_CUE_MS = 4000;

/**
 * The newest run that reports on the pull request itself, or undefined when the pull request has
 * none. Environment simulations are filed under the same pull request number, so they must not
 * stand in for a real run.
 */
export function latestRealRun(runs: readonly FlowcheckRun[]): FlowcheckRun | undefined {
  let latest: FlowcheckRun | undefined;
  for (const run of runs) {
    if (run.trigger === 'simulation') continue;
    if (!latest || run.startedAt > latest.startedAt) latest = run;
  }
  return latest;
}

export function orderJourneys(journeys: readonly JourneyResult[]): JourneyResult[] {
  return [...journeys].sort((a, b) => statusRank[a.status] - statusRank[b.status]);
}

/** Keeps the longest part of the selection that points at something in the report. */
export function sanitizeSelection(selection: FlowSelection, journeys: readonly JourneyResult[]): FlowSelection {
  const journey = journeys.find((item) => item.journeyId === selection.flow);
  if (!journey) return {};
  const step = selection.step === undefined ? undefined : journey.steps[selection.step];
  if (!step) return { flow: journey.journeyId };
  if (selection.check === undefined || !step.checks[selection.check]) return { flow: journey.journeyId, step: selection.step };
  return { flow: journey.journeyId, step: selection.step, check: selection.check };
}

/** The flow `delta` places away in the list, stopping at both ends. */
export function neighbourFlow(ordered: readonly JourneyResult[], current: string, delta: number): string | undefined {
  const index = ordered.findIndex((item) => item.journeyId === current);
  return ordered[Math.max(0, Math.min(ordered.length - 1, index + delta))]?.journeyId;
}

function position(value: string | null): number | undefined {
  return value !== null && /^[1-9]\d{0,5}$/.test(value) ? Number(value) - 1 : undefined;
}

export function readSelection(search: string): FlowSelection {
  const params = new URLSearchParams(search);
  const flow = params.get('flow');
  if (!flow || flow.length > 200) return {};
  const step = position(params.get('step'));
  if (step === undefined) return { flow };
  const check = position(params.get('check'));
  return check === undefined ? { flow, step } : { flow, step, check };
}

/** Returns `search` with the selection replaced and every other parameter kept. */
export function writeSelection(search: string, selection: FlowSelection): string {
  const params = new URLSearchParams(search);
  for (const key of ['flow', 'step', 'check']) params.delete(key);
  if (selection.flow) {
    params.set('flow', selection.flow);
    if (selection.step !== undefined) {
      params.set('step', String(selection.step + 1));
      if (selection.check !== undefined) params.set('check', String(selection.check + 1));
    }
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** Where the recording should jump to, or undefined when the selection has no moment in it. */
export function seekSeconds(journey: JourneyResult, selection: FlowSelection): number | undefined {
  const step = selection.step === undefined ? undefined : journey.steps[selection.step];
  if (!step) return undefined;
  const check = selection.check === undefined ? undefined : step.checks[selection.check];
  const atMs = check?.atMs ?? step.startMs ?? step.checks.find((item) => item.atMs !== undefined)?.atMs;
  return atMs === undefined ? undefined : Math.max(0, atMs) / 1000;
}

function timestamp(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${pad(Math.floor(total / 3_600_000))}:${pad(Math.floor(total / 60_000) % 60)}:${pad(Math.floor(total / 1000) % 60)}.${pad(total % 1000, 3)}`;
}

// A blank line would end the cue and "-->" would start a new timing line.
function cueText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Each caption stays up until the next one starts; captions at the same moment share a cue. */
export function captionsToVtt(captions: JourneyResult['captions'], durationMs: number): string {
  const cues = new Map<number, string[]>();
  for (const caption of [...captions].sort((a, b) => a.atMs - b.atMs)) {
    const text = cueText(caption.text);
    if (!text) continue;
    const start = Math.max(0, Math.round(caption.atMs));
    cues.set(start, [...(cues.get(start) ?? []), text]);
  }
  const entries = [...cues];
  const blocks = entries.map(([start, lines], index) => {
    const end = entries[index + 1]?.[0] ?? (durationMs > start ? durationMs : start + LAST_CUE_MS);
    return `${timestamp(start)} --> ${timestamp(end)}\n${lines.join('\n')}`;
  });
  return `${['WEBVTT', ...blocks].join('\n\n')}\n`;
}

/** One chapter per step. A reached step lasts until the next reached step, or the end of the recording. */
export function chapters(journey: JourneyResult): Chapter[] {
  const starts = journey.steps.map((step) => step.startMs);
  const duration = Math.max(journey.durationMs, ...starts.map((start) => start ?? 0));
  const fraction = (ms: number) => (duration > 0 ? Math.min(1, Math.max(0, ms / duration)) : 0);
  return starts.map((startMs, step) => {
    if (startMs === undefined) return { step, offset: 1, length: 0 };
    const next = starts.slice(step + 1).find((start) => start !== undefined) ?? duration;
    const offset = fraction(startMs);
    return { step, startMs, offset, length: Math.max(0, fraction(next) - offset) };
  });
}
