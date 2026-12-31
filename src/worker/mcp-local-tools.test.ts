import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { localTools } from './mcp-local-tools.ts';
import type { McpTool } from './mcp-tools/types.ts';

interface FakeJob {
  id: string;
  status: string;
}

const jobs: FakeJob[] = [
  { id: 'job-a', status: 'done' },
  { id: 'job-b', status: 'running' },
  { id: 'job-c', status: 'queued' },
];

function tools(options: { stored?: Record<string, unknown> } = {}) {
  const loadedJobs: FakeJob[] = [];
  const list = localTools<FakeJob>({
    listJobs: async () => jobs,
    loadStoredReview: (job) => {
      loadedJobs.push(job);
      return options.stored?.[job.id];
    },
  });
  const byName = (name: string): McpTool => {
    const tool = list.find((entry) => entry.name === name);
    if (!tool) throw new Error(`missing ${name}`);
    return tool;
  };
  return { list, byName, loadedJobs };
}

describe('local MCP tools (MCP-9)', () => {
  it('MCP-9 list_reviews and get_review are exposed as read-only tools with stable names', () => {
    const { list } = tools();

    expect(list.map((tool) => tool.name)).toEqual(['list_reviews', 'get_review']);
    expect(list.every((tool) => tool.readOnly)).toBe(true);
  });

  it('MCP-9 list_reviews returns the first limit jobs and defaults to fifteen', async () => {
    const { byName } = tools();
    const listReviews = byName('list_reviews');

    expect(await listReviews.handler({ limit: 2 })).toEqual([jobs[0], jobs[1]]);
    expect(z.object(listReviews.input).parse({})).toEqual({ limit: 15 });
  });

  it('MCP-9 list_reviews rejects a limit outside one to fifty', () => {
    const schema = z.object(tools().byName('list_reviews').input);

    expect(schema.safeParse({ limit: 0 }).success).toBe(false);
    expect(schema.safeParse({ limit: 51 }).success).toBe(false);
    expect(schema.safeParse({ limit: 50 }).success).toBe(true);
  });

  it('MCP-9 get_review returns the stored review of a listed job', async () => {
    const review = { summary: 'Checked the rate change.', findings: [] };
    const { byName, loadedJobs } = tools({ stored: { 'job-b': review } });

    expect(await byName('get_review').handler({ id: 'job-b' })).toEqual(review);
    expect(loadedJobs).toEqual([jobs[1]]);
  });

  it('MCP-9 get_review reports review_unavailable for an unknown id or a job with no stored review', async () => {
    const { byName } = tools({ stored: {} });

    expect(await byName('get_review').handler({ id: 'missing' })).toEqual({ error: 'review_unavailable' });
    expect(await byName('get_review').handler({ id: 'job-a' })).toEqual({ error: 'review_unavailable' });
  });
});
