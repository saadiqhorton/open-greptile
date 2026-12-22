// Review speed settings: OpenCode thinks at low effort with an output cap and a stall
// limit unless told otherwise, keeps one session per worker, and the batch settings
// reject values that would break a review.
import { describe, expect, it } from 'vitest';
import {
  parseMaxOutputTokens, parseReasoningEffort, parseReviewBatchChars, parseReviewBatchWorkers, providerFromEnv,
} from './config-schema.ts';

const go = { OPENCODE_PLAN: 'go', OPENCODE_GO_API_KEY: 'go-key', OPENCODE_GO_MODEL: 'deepseek-v4.1-flash' };

describe('OpenCode review calls', () => {
  it('think at low effort with a 90 s stall limit and no output cap by default', () => {
    expect(providerFromEnv('opencode', go)).toMatchObject({ reasoningEffort: 'low', stallMs: 90_000 });
    // A cap that a long-thinking call runs past fails the whole review, so it is opt-in.
    expect(providerFromEnv('opencode', go)).not.toHaveProperty('maxOutputTokens');
  });

  it('follow REVIEW_REASONING_EFFORT and REVIEW_MAX_OUTPUT_TOKENS, and send no effort for "default"', () => {
    expect(providerFromEnv('opencode', { ...go, REVIEW_REASONING_EFFORT: 'none', REVIEW_MAX_OUTPUT_TOKENS: '8000' }))
      .toMatchObject({ reasoningEffort: 'none', maxOutputTokens: 8000 });
    expect(providerFromEnv('opencode', { ...go, REVIEW_REASONING_EFFORT: 'default' })).not.toHaveProperty('reasoningEffort');
  });

  it('share one x-opencode-session for the life of the worker', () => {
    const header = (provider: unknown) => (provider as { headers: Record<string, string> }).headers['x-opencode-session'];
    expect(header(providerFromEnv('opencode', go))).toMatch(/^[0-9a-f-]{36}$/);
    expect(header(providerFromEnv('opencode', go))).toBe(header(providerFromEnv('opencode', go)));
  });
});

describe('other providers', () => {
  it('send a reasoning effort to OpenAI and local servers only when one is set, and never stall-limit local servers', () => {
    const local = { OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:8080/v1', OPENAI_COMPATIBLE_MODEL: 'qwen' };
    expect(providerFromEnv('openai-compatible', local)).not.toHaveProperty('reasoningEffort');
    expect(providerFromEnv('openai-compatible', local)).not.toHaveProperty('stallMs');
    expect(providerFromEnv('openai-compatible', local)).not.toHaveProperty('maxOutputTokens');
    expect(providerFromEnv('openai-compatible', { ...local, REVIEW_MAX_OUTPUT_TOKENS: '4000' })).toMatchObject({ maxOutputTokens: 4000 });
    expect(providerFromEnv('openai-compatible', { ...local, REVIEW_REASONING_EFFORT: 'low' })).toMatchObject({ reasoningEffort: 'low' });
    expect(providerFromEnv('openai', { OPENAI_API_KEY: 'k' })).not.toHaveProperty('reasoningEffort');
    expect(providerFromEnv('openai', { OPENAI_API_KEY: 'k' })).toMatchObject({ stallMs: 90_000 });
    expect(providerFromEnv('ollama', {})).not.toHaveProperty('stallMs');
  });
});

describe('batch and output settings', () => {
  it('run six batches at a time unless REVIEW_BATCH_WORKERS says otherwise', () => {
    expect(parseReviewBatchWorkers(undefined)).toBe(6);
    expect(parseReviewBatchWorkers('8')).toBe(8);
    expect(() => parseReviewBatchWorkers('9')).toThrow('REVIEW_BATCH_WORKERS');
  });

  it('leave the batch size to the engine unless REVIEW_BATCH_CHARS is set, and reject sizes that break a review', () => {
    expect(parseReviewBatchChars(undefined)).toBeUndefined();
    expect(parseReviewBatchChars(' 40000 ')).toBe(40_000);
    for (const bad of ['1999', '200001', '12000.5', 'lots']) expect(() => parseReviewBatchChars(bad), bad).toThrow('REVIEW_BATCH_CHARS');
  });

  it('accept only known reasoning efforts and sane output caps', () => {
    expect(parseReasoningEffort(undefined, 'low')).toBe('low');
    expect(parseReasoningEffort('HIGH')).toBe('high');
    expect(parseReasoningEffort('default', 'low')).toBeUndefined();
    expect(() => parseReasoningEffort('fast')).toThrow('REVIEW_REASONING_EFFORT');
    expect(parseMaxOutputTokens(undefined, 16_000)).toBe(16_000);
    expect(() => parseMaxOutputTokens('500')).toThrow('REVIEW_MAX_OUTPUT_TOKENS');
  });
});
