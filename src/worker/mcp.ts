import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { listJobs } from './remote.ts';
import { runKey } from './jobs.ts';
import { loadReview } from './store.ts';

const server = new McpServer({ name: 'open-greptile-worker', version: '0.1.0' });
const textResult = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] });

server.registerTool('list_reviews', {
  title: 'List GitHub review jobs',
  description: 'List recent review jobs and their status from this worker’s Convex instance.',
  inputSchema: { limit: z.number().int().min(1).max(50).default(15) },
  annotations: { readOnlyHint: true },
}, async ({ limit }) => textResult((await listJobs()).slice(0, limit)));

server.registerTool('get_review', {
  title: 'Get a review from this worker',
  description: 'Read full findings and cited locations from a locally stored review, if the review ran on this worker.',
  inputSchema: { id: z.string().max(100) },
  annotations: { readOnlyHint: true },
}, async ({ id }) => {
  const job = (await listJobs()).find((entry) => entry.id === id);
  const result = job && loadReview(runKey(job));
  return textResult(result ?? { error: 'review_unavailable' });
});
await server.connect(new StdioServerTransport());
