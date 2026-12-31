// Keeps docs/self-hosting-network.md in step with the endpoints the worker code
// actually calls by default.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { convexManagementUrl, githubApiUrl, githubWebUrl, providerNames } from './config-schema.ts';

const doc = readFileSync(new URL('../../docs/self-hosting-network.md', import.meta.url), 'utf8');
const modelList = readFileSync(new URL('./model-list.ts', import.meta.url), 'utf8');

describe('outbound network documentation', () => {
  it('DEPL-68 lists every default outbound destination the worker calls', () => {
    expect(githubApiUrl({})).toBe('https://api.github.com');
    expect(githubWebUrl({})).toBe('https://github.com');
    expect(convexManagementUrl({})).toBe('https://api.convex.dev/v1');
    expect(doc).toContain(`\`${githubApiUrl({})}\``);
    expect(doc).toContain(`\`${githubWebUrl({})}\``);
    expect(doc).toContain(`\`${convexManagementUrl({})}\``);
    expect(modelList).toContain("'https://api.openai.com/v1'");
    expect(modelList).toContain("'https://api.anthropic.com/v1'");
    expect(modelList).toContain("'http://127.0.0.1:11434'");
    expect(doc).toContain('`https://api.openai.com/v1`');
    expect(doc).toContain('`https://api.anthropic.com/v1`');
    expect(doc).toContain('`http://127.0.0.1:11434`');
    expect(doc).toContain('`https://opencode.ai/inference`');
    expect(doc).toContain('Container registry');
    for (const provider of providerNames) expect(doc).toContain(`MODEL_PROVIDER=${provider}`);
    expect(doc).toContain('`mcr.microsoft.com`');
  });
});
