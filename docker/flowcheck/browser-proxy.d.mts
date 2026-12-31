// Type declarations for browser-proxy.mjs, shared by the driver and scripted browser runners.
// Keep these in step with the implementation.

/** The Playwright browser launch `proxy` option. */
export interface BrowserProxy {
  /** Normalized `http://host:port` of the egress proxy. */
  server: string;
  /** Comma-separated Chromium bypass list; always includes container loopback. */
  bypass: string;
}

/**
 * Reads HTTPS_PROXY/HTTP_PROXY (and lowercase forms) plus NO_PROXY from `env`.
 * Returns undefined when no proxy is configured, and throws a plain Error on a malformed
 * or credential-bearing proxy URL.
 */
export declare function browserProxyFromEnv(env?: Record<string, string | undefined>): BrowserProxy | undefined;
