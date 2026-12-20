import { describe, expect, it } from 'vitest';
import { buildLiveDraft, digestReasoning, formatClock, formatElapsed, normalizeProse, noteSegments } from './live-trace.ts';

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

describe('reasoning digest', () => {
  // Shape copied from a real run: prose, fenced test code, escaped strings and a half-written tail.
  const reasoning = [
    'Now I need to check how `markdownToHtml` escapes HTML in src/report/html-report.ts.',
    '',
    'In `html-report.test.ts`:',
    '',
    '```ts',
    'it("renders headings, paragraphs, and lists", () => {',
    '  const html = markdownToHtml(',
    '    "# RESQ PROJECT RESCUE REPORT\\n\\n## 1. WHAT THIS PROJECT IS\\nA project.",',
    '  );',
    '```',
    '',
    'Inline test:',
    '`markdownToHtml("Use `npm test` and **bold** text.\\n\\n```ts\\nconst x = 1 < 2;\\n```")`',
    'line0 paragraph.push "Use `npm test` and **bold** text."; blank flush. renderInline: split on code -> parts ["Use ",',
    'XSS test: `# Report\\n\\n<script>alert(\'xss\')</script>`',
    '- The escape runs **before** bold replacement, so `<` is safe.',
    'So the renderer looks correct. Next I will check the',
  ].join('\n');

  it('keeps only complete prose lines and drops code, escapes and the unfinished tail', () => {
    const { notes, files } = digestReasoning(reasoning);
    expect(notes).toEqual([
      'Now I need to check how `markdownToHtml` escapes HTML in src/report/html-report.ts.',
      'In `html-report.test.ts`',
      'The escape runs before bold replacement, so `<` is safe.',
      'So the renderer looks correct.',
    ]);
    expect(files).toEqual(['html-report.test.ts', 'src/report/html-report.ts']);
    for (const note of notes) {
      expect(note).not.toContain('\\n');
      expect(note).not.toContain('```');
    }
  });

  it('skips the clipped head of a truncated window', () => {
    const { notes } = digestReasoning('ing the retry path and then\n\nThe ledger write is idempotent.\n', { truncated: true });
    expect(notes).toEqual(['The ledger write is idempotent.']);
    expect(digestReasoning('only one clipped paragraph.', { truncated: true }).notes).toEqual([]);
  });

  it('shortens overlong lines at a sentence boundary or drops them', () => {
    const sentence = 'The retry path reuses the order id as the idempotency key for every attempt.';
    const long = `${sentence} ${sentence} ${sentence} ${sentence}`;
    const [note] = digestReasoning(`${long}\n`).notes;
    expect(note!.endsWith('attempt. …')).toBe(true);
    expect(note!.length).toBeLessThanOrEqual(284);
    expect(digestReasoning(`${'word '.repeat(80)}\n`).notes).toEqual([]);
  });

  it('splits inline code for rendering and formats timeline clocks', () => {
    expect(noteSegments('Check `retry.ts` now')).toEqual([
      { code: false, text: 'Check ' }, { code: true, text: 'retry.ts' }, { code: false, text: ' now' },
    ]);
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(114_000)).toBe('1:54');
  });
});
