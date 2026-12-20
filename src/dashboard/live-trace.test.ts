import { describe, expect, it } from 'vitest';
import { buildLiveTrace, formatElapsed, normalizeContent, normalizeProse } from './live-trace.ts';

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

describe('live trace content normalization', () => {
  it('never exposes partial JSON tokens or mid-word summary text', () => {
    expect(normalizeContent('{"summary":"Retried orders ')).toEqual({
      paragraphs: [], pending: true, structured: true,
    });
    expect(normalizeContent('{"summary":"Retried orders can be charged twice. The retry')).toEqual({
      paragraphs: [{ label: 'Summary', text: 'Retried orders can be charged twice.' }],
      pending: true,
      structured: true,
    });
    expect(normalizeContent('{"summ')).toEqual({ paragraphs: [], pending: true, structured: true });
  });

  it('extracts readable paragraphs from a complete structured review', () => {
    const raw = JSON.stringify({
      summary: 'Retried orders can be charged twice.\n\nA second paragraph explains why.',
      findings: [{ title: 'Duplicate charge', body: 'The retry uses a new idempotency key.' }],
      diagram: null,
      draftTests: null,
    });
    expect(normalizeContent(raw)).toEqual({
      paragraphs: [
        { label: 'Summary', text: 'Retried orders can be charged twice.' },
        { label: 'Summary', text: 'A second paragraph explains why.' },
        { label: 'Finding', text: 'Duplicate charge' },
        { label: 'Finding detail', text: 'The retry uses a new idempotency key.' },
      ],
      pending: false,
      structured: true,
    });
  });

  it('decodes JSON escapes safely and stops before incomplete escapes', () => {
    expect(normalizeContent('{"summary":"Price \\u00')).toEqual({
      paragraphs: [], pending: true, structured: true,
    });
    expect(normalizeContent('{"summary":"He said \\"check the order\\"."}')).toEqual({
      paragraphs: [{ label: 'Summary', text: 'He said "check the order".' }],
      pending: false,
      structured: true,
    });
  });

  it('falls back to readable prose only when content is not structured JSON', () => {
    expect(normalizeContent('The model could not review this patch. Retrying')).toEqual({
      paragraphs: [{ label: 'Model', text: 'The model could not review this patch.' }],
      pending: true,
      structured: false,
    });
  });

  it('deriving the trace repeatedly from cumulative snapshots never duplicates paragraphs', () => {
    const raw = JSON.stringify({ summary: 'One sentence. Two sentences.', findings: [] });
    const first = buildLiveTrace('Thinking about the diff.', raw);
    const second = buildLiveTrace('Thinking about the diff.', raw);
    expect(second).toEqual(first);
    expect(first.paragraphs.map((paragraph) => paragraph.text)).toEqual([
      'Thinking about the diff.', 'One sentence. Two sentences.',
    ]);
    expect(first.paragraphs.map((paragraph) => paragraph.kind)).toEqual(['reasoning', 'content']);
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
