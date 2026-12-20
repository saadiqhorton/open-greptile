import { describe, expect, it } from 'vitest';
import { buildLiveDraft, formatElapsed, normalizeProse } from './live-trace.ts';

describe('live trace prose buffering', () => {
  it('holds back partial words and sentences until a safe boundary', () => {
    expect(normalizeProse('')).toEqual({ paragraphs: [], pending: false });
    expect(normalizeProse('Inspecting the ')).toEqual({ paragraphs: [], pending: true });
    expect(normalizeProse('Inspecting the retry path.')).toEqual({
      paragraphs: ['Inspecting the retry path.'], pending: false,
    });
    expect(normalizeProse('Inspecting the retry path. Next')).toEqual({
      paragraphs: ['Inspecting the retry path.'], pending: true,
    });
    expect(normalizeProse('Inspecting the retry path. Next step.\n\nSecond paragraph')).toEqual({
      paragraphs: ['Inspecting the retry path. Next step.'], pending: true,
    });
    expect(normalizeProse('Inspecting the retry path. Next step.\n\nSecond paragraph.')).toEqual({
      paragraphs: ['Inspecting the retry path. Next step.', 'Second paragraph.'], pending: false,
    });
  });

  it('keeps complete lines stable while the current line is unfinished', () => {
    expect(normalizeProse('Line one of the thought\nLine two of the thought\npartial')).toEqual({
      paragraphs: ['Line one of the thought\nLine two of the thought'], pending: true,
    });
    expect(normalizeProse('Line one of the thought\n')).toEqual({
      paragraphs: ['Line one of the thought'], pending: false,
    });
  });
});

describe('live structured draft parsing', () => {
  it('exposes a summary sentence only once it is stable and never mid-word', () => {
    expect(buildLiveDraft('{"summary":"Retried orders ')).toMatchObject({
      structured: true, summary: '', findings: [], pending: true, hasContent: false,
    });
    expect(buildLiveDraft('{"summary":"Retried orders can be charged twice. The retry')).toMatchObject({
      structured: true,
      summary: 'Retried orders can be charged twice.',
      findings: [],
      pending: true,
      hasContent: true,
    });
    expect(buildLiveDraft('{"summary":"Retried orders can be charged twice."')).toMatchObject({
      structured: true,
      summary: 'Retried orders can be charged twice.',
      pending: true,
      hasContent: true,
    });
    expect(buildLiveDraft('{"summary":"Retried orders can be charged twice.","findings":[]}')).toMatchObject({
      structured: true,
      summary: 'Retried orders can be charged twice.',
      pending: false,
      complete: true,
      hasContent: true,
    });
    expect(buildLiveDraft('{"summ')).toMatchObject({
      structured: true, summary: '', findings: [], pending: true, hasContent: false,
    });
  });

  it('builds finding cards progressively as path, severity, title, detail and suggestion arrive', () => {
    const partialHead = '{"summary":"Retried orders can be charged twice.","findings":[{"path":"src/retry.ts","line":42,"side":"RIGHT","severity":"P1","title":"Duplicate charge","body":"The retry uses a';
    expect(buildLiveDraft(partialHead)).toMatchObject({
      summary: 'Retried orders can be charged twice.',
      findings: [{
        index: 0,
        path: 'src/retry.ts',
        line: 42,
        severity: 'P1',
        title: 'Duplicate charge',
      }],
      pending: true,
    });
    expect(buildLiveDraft(partialHead).findings[0]?.detail).toBeUndefined();

    const partialBody = `${partialHead} new idempotency key. Next`;
    expect(buildLiveDraft(partialBody).findings[0]).toMatchObject({
      path: 'src/retry.ts',
      line: 42,
      severity: 'P1',
      title: 'Duplicate charge',
      detail: 'The retry uses a new idempotency key.',
    });

    const complete = JSON.stringify({
      summary: 'Retried orders can be charged twice.',
      findings: [{
        path: 'src/retry.ts',
        line: 42,
        side: 'RIGHT',
        severity: 'P1',
        title: 'Duplicate charge',
        body: 'The retry uses a new idempotency key.\n\nA second paragraph explains why.',
        evidence: 'const key = randomUUID();',
        category: 'logic',
        nitpick: false,
        suggestion: 'const key = `order:${order.id}`;',
        suggestionIsReplacement: true,
      }],
      diagram: null,
      draftTests: null,
    });
    expect(buildLiveDraft(complete)).toMatchObject({
      structured: true,
      complete: true,
      pending: false,
      summary: 'Retried orders can be charged twice.',
      findings: [{
        index: 0,
        severity: 'P1',
        path: 'src/retry.ts',
        line: 42,
        title: 'Duplicate charge',
        detail: 'The retry uses a new idempotency key.\n\nA second paragraph explains why.',
        suggestion: 'const key = `order:${order.id}`;',
      }],
    });
  });

  it('holds a line number until the JSON number is delimited', () => {
    expect(buildLiveDraft('{"findings":[{"path":"src/a.ts","line":12').findings[0]).toMatchObject({ path: 'src/a.ts' });
    expect(buildLiveDraft('{"findings":[{"path":"src/a.ts","line":12').findings[0]?.line).toBeUndefined();
    expect(buildLiveDraft('{"findings":[{"path":"src/a.ts","line":12,').findings[0]?.line).toBe(12);
  });

  it('decodes JSON escapes safely, stops before incomplete escapes and keeps HTML as text', () => {
    expect(buildLiveDraft('{"summary":"Price \\u00')).toMatchObject({ summary: '', pending: true, hasContent: false });
    expect(buildLiveDraft('{"summary":"He said \\"check the order\\"."}').summary).toBe('He said "check the order".');
    expect(buildLiveDraft('{"summary":"<img src=x onerror=alert(1)> is unsafe."}').summary).toBe('<img src=x onerror=alert(1)> is unsafe.');
  });

  it('never exposes raw JSON keys, braces or partial tokens as draft prose', () => {
    const draft = buildLiveDraft('{"summary":"Safe sentence.","findings":[{"title":"Dup');
    expect(draft.summary).toBe('Safe sentence.');
    expect(draft.findings).toEqual([]);
    expect(draft.summary).not.toContain('{');
    expect(draft.summary).not.toContain('"findings"');
    expect(draft.findings.every((finding) => !JSON.stringify(finding).includes('{'))).toBe(true);
  });

  it('falls back to readable prose only when content is not structured JSON', () => {
    expect(buildLiveDraft('The model could not review this patch. Retrying')).toEqual({
      structured: false,
      summary: 'The model could not review this patch.',
      findings: [],
      pending: true,
      complete: false,
      hasContent: true,
    });
    expect(buildLiveDraft('```json\n{"summary":"hidden until parsed"}')).toMatchObject({
      structured: true, summary: '', findings: [], pending: true, hasContent: false,
    });
  });

  it('deriving the draft repeatedly from cumulative snapshots is stable', () => {
    const raw = JSON.stringify({
      summary: 'One sentence. Two sentences.',
      findings: [{ path: 'src/a.ts', line: 3, severity: 'P2', title: 'Small issue', body: 'Explain it.' }],
    });
    const first = buildLiveDraft(raw);
    const second = buildLiveDraft(raw);
    expect(second).toEqual(first);
    expect(first.findings).toHaveLength(1);
    expect(first.summary.split('One sentence.').length - 1).toBe(1);
  });
});

describe('live trace elapsed formatting', () => {
  it('formats seconds, minutes and hours compactly', () => {
    expect(formatElapsed(-500)).toBe('0s');
    expect(formatElapsed(12_400)).toBe('12s');
    expect(formatElapsed(65_000)).toBe('1m 05s');
    expect(formatElapsed(3_660_000)).toBe('1h 01m');
  });
});
