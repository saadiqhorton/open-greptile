// Type declarations for egress-proxy.mjs, the canonical Flowcheck egress proxy.
// Keep these in step with the implementation: the proxy is the same file inside and outside
// the sandbox image, so this is the only description of its public surface.

export interface EgressProxy {
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface EgressProxyOptions {
  allowedDomains: string[];
  host?: string;
  port?: number;
}

export interface EgressProxyCliOptions {
  env?: Record<string, string | undefined>;
  host?: string;
  port?: number;
  stdout?: { write(chunk: string): unknown };
}

/** Printed on stdout exactly once, after the proxy is listening. */
export declare const READY_LINE: 'flowcheck-egress-ready';
/** Port the proxy listens on inside its container. */
export declare const DEFAULT_PORT: 3128;

/**
 * Starts the allowlist proxy and resolves once it is listening. Rejects on an invalid
 * allowlist rather than starting an open proxy.
 */
export declare function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy>;

/** Parses and validates the JSON allowlist the proxy container receives. */
export declare function parseAllowedDomains(raw: string | undefined): string[];

/** Command-line entry point: reads the allowlist from the environment, binds 0.0.0.0:3128. */
export declare function startEgressProxyCli(options?: EgressProxyCliOptions): Promise<EgressProxy>;
