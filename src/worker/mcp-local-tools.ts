import { z } from 'zod';
import type { McpTool } from './mcp-tools/types.ts';

/** Dependencies of the worker-local MCP tools. mcp.ts supplies the real job list and stored reviews. */
export interface LocalToolDeps<Job extends { id: string }> {
  listJobs: () => Promise<Job[]>;
  loadStoredReview: (job: Job) => unknown;
}

/** `list_reviews` and `get_review`: read-only views of jobs and reviews stored on this worker. */
export function localTools<Job extends { id: string }>(deps: LocalToolDeps<Job>): McpTool[] {
  return [
    {
      name: 'list_reviews',
      description: 'List recent review jobs and their status from this worker’s Convex instance.',
      input: { limit: z.number().int().min(1).max(50).default(15) },
      readOnly: true,
      handler: async (args) => (await deps.listJobs()).slice(0, args.limit as number),
    },
    {
      name: 'get_review',
      description: 'Read full findings and cited locations from a locally stored review, if the review ran on this worker.',
      input: { id: z.string().max(100) },
      readOnly: true,
      handler: async (args) => {
        const job = (await deps.listJobs()).find((entry) => entry.id === args.id);
        const result = job ? deps.loadStoredReview(job) : undefined;
        return result ?? { error: 'review_unavailable' };
      },
    },
  ];
}
