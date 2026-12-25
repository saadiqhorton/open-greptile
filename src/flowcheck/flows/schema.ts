import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Flow } from '../types.ts';

export class FlowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlowError';
  }
}

const FLOW_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SCREENSHOT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DESKTOP_KEYS = /^[A-Za-z0-9+_ -]{1,60}$/;

const shortText = (max: number) => z.string().min(1).max(max);
const locator = (max: number) => z.string().min(1).max(max);

const hasPathTraversal = (surface: string) => surface.split('/').includes('..');

const goto = z.strictObject({
  kind: z.literal('goto'),
  path: z
    .string()
    .max(500)
    .refine((p) => p.startsWith('/'), { message: 'goto path must start with "/"' })
    .refine((p) => !p.startsWith('//'), { message: 'goto path must not be protocol-relative' })
    .refine((p) => !p.includes('://'), { message: 'goto path must not contain "://"' })
    // URL parsing turns a backslash into a slash and drops tabs and newlines, so "/\\evil.example" would leave the app.
    .refine((p) => /^\/[^\\\s\x00-\x1f\x7f]*$/.test(p), { message: 'goto path must not contain backslashes, spaces or control characters' }),
});

const click = z
  .strictObject({
    kind: z.literal('click'),
    role: locator(300).optional(),
    name: locator(300).optional(),
    text: locator(300).optional(),
    selector: locator(300).optional(),
  })
  .refine((s) => s.role !== undefined || s.name !== undefined || s.text !== undefined || s.selector !== undefined, {
    message: 'click needs at least one of role, name, text or selector',
  });

const fill = z
  .strictObject({
    kind: z.literal('fill'),
    label: locator(300).optional(),
    selector: locator(300).optional(),
    value: z.string().max(2000),
  })
  .refine((s) => s.label !== undefined || s.selector !== undefined, {
    message: 'fill needs at least one of label or selector',
  });

const expectText = z.strictObject({
  kind: z.literal('expect_text'),
  text: shortText(500),
});

const expectUrl = z.strictObject({
  kind: z.literal('expect_url'),
  pattern: shortText(200).refine(
    (pattern) => {
      try {
        new RegExp(pattern);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'expect_url pattern must be a valid regular expression' },
  ),
});

const waitMs = z.strictObject({
  kind: z.literal('wait_ms'),
  ms: z.number().int().min(0).max(10000),
});

const screenshot = z.strictObject({
  kind: z.literal('screenshot'),
  name: z.string().regex(SCREENSHOT_NAME),
});

const caption = z.strictObject({
  kind: z.literal('caption'),
  text: shortText(300),
});

const desktopClick = z.strictObject({
  kind: z.literal('desktop_click'),
  x: z.number().int().min(0).max(7680),
  y: z.number().int().min(0).max(4320),
});

const desktopType = z.strictObject({
  kind: z.literal('desktop_type'),
  text: shortText(500).refine((t) => !t.includes('\u0000'), { message: 'desktop_type text must not contain NUL' }),
});

const desktopKey = z.strictObject({
  kind: z.literal('desktop_key'),
  keys: z.string().regex(DESKTOP_KEYS),
});

const flowStep = z.discriminatedUnion('kind', [
  goto,
  click,
  fill,
  expectText,
  expectUrl,
  waitMs,
  screenshot,
  caption,
  desktopClick,
  desktopType,
  desktopKey,
]);

const BROWSER_ONLY_KINDS = new Set(['goto', 'click', 'fill', 'expect_text', 'expect_url']);
const DESKTOP_ONLY_KINDS = new Set(['desktop_click', 'desktop_type', 'desktop_key']);

const flowSchema = z
  .strictObject({
    id: z.string().regex(FLOW_ID),
    title: shortText(120),
    persona: shortText(120),
    mode: z.enum(['browser', 'desktop']).default('browser'),
    preconditions: z.array(shortText(300)).max(20),
    surfaces: z
      .array(
        shortText(200)
          .refine((s) => !s.startsWith('/'), { message: 'surface must not start with "/"' })
          .refine((s) => !hasPathTraversal(s), { message: 'surface must not contain a ".." segment' }),
      )
      .max(50),
    steps: z.array(flowStep).min(1).max(60),
  })
  .superRefine((flow, ctx) => {
    flow.steps.forEach((step, index) => {
      if (flow.mode === 'browser' && DESKTOP_ONLY_KINDS.has(step.kind)) {
        ctx.addIssue({ code: 'custom', path: ['steps', index, 'kind'], message: 'desktop step in browser flow' });
      }
      if (flow.mode === 'desktop' && BROWSER_ONLY_KINDS.has(step.kind)) {
        ctx.addIssue({ code: 'custom', path: ['steps', index, 'kind'], message: 'browser step in desktop flow' });
      }
    });
  });

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.length > 0 ? issue.path.map(String).join('.') : 'flow';
      return `${where}: ${issue.message}`;
    })
    .join('; ');
}

/** Validates an unknown value as a flow. Throws FlowError naming the failing field path. */
export function parseFlow(input: unknown): Flow {
  const result = flowSchema.safeParse(input);
  if (!result.success) {
    throw new FlowError(formatIssues(result.error));
  }
  return result.data as Flow;
}

/** Parses flow JSON text, then validates it with parseFlow. */
export function parseFlowText(text: string): Flow {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FlowError('invalid JSON');
  }
  return parseFlow(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) out[key] = canonicalize(record[key]);
    }
    return out;
  }
  return value;
}

/** sha256 (lowercase hex) of the flow's canonical JSON: sorted keys, no whitespace. */
export function flowHash(flow: Flow): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(flow))).digest('hex');
}
