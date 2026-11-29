import mcp from "@convex-dev/mcp/convex.config.js";
import { defineApp } from "convex/server";
import { v } from "convex/values";

const app = defineApp({
  env: {
    GITHUB_INSTALLATION_ID: v.optional(v.string()),
    WORKER_TOKEN: v.optional(v.string()),
    MCP_CONSENT_TOKEN: v.optional(v.string()),
    MCP_OAUTH_REDIRECT_URIS: v.optional(v.string()),
  },
});
app.use(mcp);
export default app;
