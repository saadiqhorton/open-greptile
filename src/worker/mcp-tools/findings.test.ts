import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { repositoryIdFor, type V1Repository } from '../api-v1/routes.ts';
import { saveReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { findingTools } from './findings.ts';
import { McpToolError, type McpTool } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const runKey = (job: Job) => `${job.id}:${job.generation}`;

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'number'>): Job {
  return {
    generation: 1,
    owner: 'Acme',
    repo: 'Widgets',
    head: 'a'.repeat(40),
    status: 'completed',
    createdAt: 1_000,
    ...overrides,
  } as Job;
}

interface TestFinding {
  path: string;
  line: number;
  severity: string;
  title: string;
  body: string;
}

function finding(path: string, title: string, body: string, line = 4): TestFinding {
  return { path, line, severity: 'P1', title, body };
}

function review(findings: TestFinding[], outsideDiff: TestFinding[] = []): StoredReview {
  return {
    summary: 'Summary text.',
    verdict: 'findings',
    confidence: 4,
    findings,
    outsideDiff,
    filesReviewed: 2,
  } as unknown as StoredReview;
}

const repository = { owner: 'Acme', repo: 'Widgets', defaultBranch: 'main' } as unknown as V1Repository;
const repositoryId = repositoryIdFor(repository);

const reviewA = job({ id: 'job-a', number: 7, createdAt: 3_000 });
const reviewB = job({ id: 'job-b', number: 7, createdAt: 2_000, generation: 2 });
const otherPull = job({ id: 'job-c', number: 8, createdAt: 4_000 });
const running = job({ id: 'job-run', number: 7, createdAt: 5_000, status: 'reviewing' });
const jobs = [reviewA, reviewB, otherPull, running];

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-findings-'));
  state.dataDir = dataDir;
  saveReview(runKey(reviewA), review(
    [finding('src/a.ts', 'First', 'alpha'), finding('src/a.ts', 'Second', 'beta', 9)],
    [finding('docs/a.md', 'Outside', 'gamma', 1)],
  ), { repo: 'acme/widgets', number: 7 });
  saveReview(runKey(reviewB), review([finding('src/b.ts', 'Newer run', 'delta')]), { repo: 'acme/widgets', number: 7 });
  saveReview(runKey(otherPull), review([finding('src/c.ts', 'Other PR', 'epsilon')]), { repo: 'acme/widgets', number: 8 });
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const deps = { repositories: async () => [repository], jobs: async () => jobs };

function toolNamed(name: string): McpTool {
  const tool = findingTools(deps).find((entry) => entry.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

async function call(name: string, args: Record<string, unknown>) {
  const tool = toolNamed(name);
  return tool.handler(z.object(tool.input).parse(args));
}

describe('get_code_review (MCP-50)', () => {
  it('MCP-50 get_code_review returns the completed review with findings, and null while running', async () => {
    const result = await call('get_code_review', { id: 'job-a' }) as {
      id: string; verdict: string; confidence: number; summary: string; findings: Array<{ title: string }>; outsideDiff: Array<{ title: string }>;
    };
    expect(result).toMatchObject({ id: 'job-a', verdict: 'findings', confidence: 4, summary: 'Summary text.' });
    expect(result.findings.map((entry) => entry.title)).toEqual(['First', 'Second']);
    expect(result.outsideDiff.map((entry) => entry.title)).toEqual(['Outside']);
    expect(await call('get_code_review', { id: 'job-run' })).toBeNull();
  });

  it('MCP-50 get_code_review reports not_found for an unknown id', async () => {
    await expect(call('get_code_review', { id: 'job-missing' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(call('get_code_review', { id: 'job-missing' })).rejects.toBeInstanceOf(McpToolError);
  });
});

describe('list_findings (MCP-62)', () => {
  it('MCP-62 list_findings lists findings for exactly one reviewId and paginates with cursor', async () => {
    const first = await call('list_findings', { reviewId: 'job-a', pageSize: 2 }) as { findings: Array<{ title: string; reviewId: string; kind: string }>; nextCursor: string | null };
    expect(first.findings.map((entry) => entry.title)).toEqual(['First', 'Second']);
    expect(first.findings.every((entry) => entry.reviewId === 'job-a')).toBe(true);
    expect(first.nextCursor).toBe('2');
    const second = await call('list_findings', { reviewId: 'job-a', pageSize: 2, cursor: first.nextCursor }) as { findings: Array<{ title: string; kind: string }>; nextCursor: string | null };
    expect(second.findings).toEqual([expect.objectContaining({ title: 'Outside', kind: 'outside_diff' })]);
    expect(second.nextCursor).toBeNull();
  });

  it('MCP-62 list_findings filters by repositoryId and mergeRequestKey, newest review first', async () => {
    const result = await call('list_findings', { repositoryId, mergeRequestKey: '7' }) as { findings: Array<{ title: string }> };
    // Both completed reviews of pull request 7, not the one for pull request 8 or the running one.
    expect(result.findings.map((entry) => entry.title)).toEqual(['First', 'Second', 'Outside', 'Newer run']);
  });

  it('MCP-62 list_findings rejects zero or combined filters with bad_request', async () => {
    await expect(call('list_findings', {})).rejects.toMatchObject({ code: 'bad_request' });
    await expect(call('list_findings', { reviewId: 'job-a', repositoryId })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(call('list_findings', { repositoryId })).rejects.toMatchObject({ code: 'bad_request' });
  });
});
