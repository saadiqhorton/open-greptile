import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { installedRepositories, pullRequestCommitFiles } from './github.ts';
import { listJobs } from './remote.ts';
import { runKey } from './jobs.ts';
import { loadReview, withPullDetails } from './store.ts';
import { createMcpServer } from './mcp-server.ts';
import { catalogTools } from './mcp-tools/catalog.ts';
import { reviewTools } from './mcp-tools/reviews.ts';
import { settingsTools } from './mcp-tools/settings.ts';
import { analyticsTools } from './mcp-tools/analytics.ts';
import { findingTools } from './mcp-tools/findings.ts';
import { pullRequestTools } from './mcp-tools/pull-requests.ts';
import { commentTools } from './mcp-tools/comments.ts';
import type { McpDeps, McpTool } from './mcp-tools/types.ts';

const deps: McpDeps = {
  repositories: () => installedRepositories().catch(() => []),
  jobs: async () => withPullDetails(await listJobs()),
};

const localTools: McpTool[] = [
  {
    name: 'list_reviews',
    description: 'List recent review jobs and their status from this worker’s Convex instance.',
    input: { limit: z.number().int().min(1).max(50).default(15) },
    readOnly: true,
    handler: async (args) => (await listJobs()).slice(0, args.limit as number),
  },
  {
    name: 'get_review',
    description: 'Read full findings and cited locations from a locally stored review, if the review ran on this worker.',
    input: { id: z.string().max(100) },
    readOnly: true,
    handler: async (args) => {
      const job = (await listJobs()).find((entry) => entry.id === args.id);
      const result = job && loadReview(runKey(job));
      return result ?? { error: 'review_unavailable' };
    },
  },
];

const server = createMcpServer([...localTools, ...reviewTools(deps), ...catalogTools(deps), ...settingsTools(deps), ...analyticsTools(deps), ...findingTools(deps), ...pullRequestTools(deps), ...commentTools({ ...deps, commitFiles: pullRequestCommitFiles })]);
await server.connect(new StdioServerTransport());
