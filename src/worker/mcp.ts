import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fileChangedSince, installedRepositories, pullRequestCommitFiles } from './github.ts';
import { listJobs } from './remote.ts';
import { runKey } from './jobs.ts';
import { loadReview, withPullDetails } from './store.ts';
import { createMcpServer } from './mcp-server.ts';
import { localTools } from './mcp-local-tools.ts';
import { catalogTools } from './mcp-tools/catalog.ts';
import { reviewTools } from './mcp-tools/reviews.ts';
import { settingsTools } from './mcp-tools/settings.ts';
import { analyticsTools } from './mcp-tools/analytics.ts';
import { findingTools } from './mcp-tools/findings.ts';
import { pullRequestTools } from './mcp-tools/pull-requests.ts';
import { commentTools } from './mcp-tools/comments.ts';
import { reportTools } from './mcp-tools/reports.ts';
import type { McpDeps } from './mcp-tools/types.ts';

const deps: McpDeps = {
  repositories: () => installedRepositories().catch(() => []),
  jobs: async () => withPullDetails(await listJobs()),
};

const server = createMcpServer([...localTools({ listJobs, loadStoredReview: (job) => loadReview(runKey(job)) }), ...reviewTools(deps), ...catalogTools(deps), ...settingsTools(deps), ...analyticsTools(deps), ...findingTools(deps), ...pullRequestTools(deps), ...reportTools(deps), ...commentTools({ ...deps, commitFiles: pullRequestCommitFiles, fileChangedSince })]);
await server.connect(new StdioServerTransport());
