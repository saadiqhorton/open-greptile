import { McpServer, tool } from "@convex-dev/mcp";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { env, internalMutation, internalQuery } from "./_generated/server";
import { mcpPrincipal, reviewReadScope, reviewStatusFields } from "./reviewStatus";

export const mcp: McpServer = new McpServer(components.mcp, {
  name: "open-greptile",
  version: "0.1.0",
  instructions: "Inspect automatic GitHub review status and follow the links to GitHub for finding details.",
  consentUrl: `${env.CONVEX_SITE_URL}/mcp/consent`,
  deviceFlow: false,
  scopes: { [reviewReadScope]: "Read GitHub review metadata for this instance" },
  tools: {
    list_recent_reviews: tool({
      description: "List recent GitHub review activity, including status, finding counts, and links.",
      args: { limit: v.optional(v.number()) },
      returns: v.object({ reviews: v.array(reviewStatusFields) }),
      scope: reviewReadScope,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      handler: (ctx, args, user) => ctx.runQuery(internal.reviewStatus.listRecent, { ...args, user }),
    }),
    get_review_status: tool({
      description: "Get the latest automatic review for a GitHub pull request by repository and PR number.",
      args: { owner: v.string(), repo: v.string(), pullRequestNumber: v.number() },
      returns: v.object({ review: v.union(v.null(), reviewStatusFields) }),
      scope: reviewReadScope,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      handler: (ctx, args, user) => ctx.runQuery(internal.reviewStatus.get, { ...args, user }),
    }),
  },
});

export const { createApiKeyForUser } = mcp.internalApi();

export const revokeApiKey = internalMutation({
  args: { id: v.string() },
  handler: (ctx, { id }) => ctx.runMutation(components.mcp.grants.revoke, {
    userId: mcpPrincipal,
    grantId: id,
  }),
});

export const listConnections = internalQuery({
  args: {},
  handler: async (ctx) => {
    const grants = await ctx.runQuery(components.mcp.grants.list, { userId: mcpPrincipal });
    return grants.map((grant) => ({
      id: grant._id,
      kind: grant.kind,
      name: grant.name,
      scopes: grant.scopes,
      createdAt: grant._creationTime,
      lastUsedAt: grant.lastUsedAt,
    }));
  },
});
