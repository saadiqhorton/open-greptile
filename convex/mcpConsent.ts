import type { HttpRouter } from "convex/server";
import { components } from "./_generated/api";
import { env, httpAction, type ActionCtx } from "./_generated/server";
import { BodyTooLarge, constantTimeEqual, readBytes } from "./httpSecurity";
import { mcpPrincipal, reviewReadScope } from "./reviewStatus";

const consentPath = "/mcp/consent";
const tokenPattern = /^[A-Za-z0-9_-]{43,128}$/;
const requestPattern = /^mcp_req_[A-Za-z0-9_-]{22}$/;
const commonHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function escapeHtml(value: string) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return value.replace(/[&<>"']/g, (entity) => entities[entity as keyof typeof entities]);
}

function document(title: string, content: string, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
</head><body><main><h1>${title}</h1>${content}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      ...commonHeaders,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function adminToken() {
  const token = env.MCP_CONSENT_TOKEN;
  return token && token !== env.WORKER_TOKEN && tokenPattern.test(token) ? token : null;
}

function redirectTarget(value: string | undefined) {
  if (!value || !env.MCP_OAUTH_REDIRECT_URIS?.split(",").map((uri) => uri.trim()).includes(value)) return null;
  try {
    const url = new URL(value);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) return null;
    return url;
  } catch {
    return null;
  }
}

async function pending(ctx: ActionCtx, requestId: string | null) {
  if (!requestId || !requestPattern.test(requestId)) return null;
  const request = await ctx.runQuery(components.mcp.oauth.getAuthRequest, { requestId });
  if (!request || request.kind !== "redirect" || request.status !== "pending" ||
    request.scopes.length !== 1 || request.scopes[0] !== reviewReadScope ||
    !redirectTarget(request.redirectUri)) return null;
  return request;
}

const unavailable = () => document(
  "MCP approval unavailable",
  "<p>The request expired, the redirect URI is not configured, or administrator consent is disabled.</p>",
  403,
);

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function registerConsent(http: HttpRouter) {
  http.route({
    path: consentPath,
    method: "GET",
    handler: httpAction(async (ctx, request) => {
      const requestId = new URL(request.url).searchParams.get("request");
      if (!adminToken() || !requestId) return unavailable();
      const details = await pending(ctx, requestId);
      if (!details || !details.redirectUri) return unavailable();

      return document("Connect an MCP agent", `
<p>Agent name (unverified) <strong>${escapeHtml(details.clientName ?? "Unnamed client")}</strong></p>
<p>Redirect <code>${escapeHtml(details.redirectUri)}</code></p>
<p>Permission <strong>Read review status, finding counts, and GitHub links for this instance</strong></p>
<form action="${consentPath}" method="post">
<input type="hidden" name="request" value="${escapeHtml(requestId)}">
<p><label>Instance approval token <input type="password" name="token" maxlength="128" autocomplete="off" required></label></p>
<button name="decision" value="approve">Approve</button>
<button name="decision" value="deny">Deny</button>
</form>`);
    }),
  });

  http.route({
    path: consentPath,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const expected = adminToken();
      if (!expected || request.headers.get("Origin") !== new URL(env.CONVEX_SITE_URL).origin ||
        !request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")) {
        return unavailable();
      }

      let fields: URLSearchParams;
      try {
        fields = new URLSearchParams(new TextDecoder().decode(await readBytes(request, 1024)));
      } catch (error) {
        return document("Invalid approval request", "", error instanceof BodyTooLarge ? 413 : 400);
      }
      const requestId = fields.get("request");
      const token = fields.get("token");
      const decision = fields.get("decision");
      if (!requestId || !token || !tokenPattern.test(token) || !(await constantTimeEqual(token, expected)) ||
        (decision !== "approve" && decision !== "deny")) return unavailable();

      if (!(await pending(ctx, requestId))) return unavailable();
      const approved = decision === "approve";
      const code = approved ? hex(crypto.getRandomValues(new Uint8Array(32))) : undefined;
      const codeHash = code === undefined
        ? undefined
        : hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code))));
      const decided = await ctx.runMutation(components.mcp.oauth.decideAuthRequest, {
        requestId,
        userId: mcpPrincipal,
        approved,
        codeHash,
        codeTtlMs: 120_000,
      });
      if (!decided || decided.kind !== "redirect") return unavailable();

      const redirect = redirectTarget(decided.redirectUri);
      if (!redirect) return unavailable();
      if (decided.state !== undefined) redirect.searchParams.set("state", decided.state);
      redirect.searchParams.set("iss", env.CONVEX_SITE_URL.replace(/\/+$/, ""));
      if (code) redirect.searchParams.set("code", code);
      else redirect.searchParams.set("error", "access_denied");

      // A link avoids forwarding the password form to another origin and
      // keeps the consent page's form-action policy limited to this instance.
      return document(approved ? "Agent approved" : "Agent connection declined",
        `<p><a href="${escapeHtml(redirect.toString())}" rel="noreferrer noopener">Return to the agent</a></p>`);
    }),
  });
}
