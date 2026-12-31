// GET /.well-known/opengreptile-deployment: lets a CLI or client find the web
// origin of a self-hosted deployment from its base host alone.
import { resolvePublicUrl } from './status.ts';

export const DEPLOYMENT_DISCOVERY_PATH = '/.well-known/opengreptile-deployment';

export type DeploymentDiscovery = { webBaseUrl: string };

/** The public origin when one is configured, else the local dashboard listener. */
export function deploymentDiscovery(env: Record<string, string | undefined>, listeningPort?: number): DeploymentDiscovery {
  const configured = resolvePublicUrl(env)?.replace(/\/+$/, '');
  // The listener's own port is right even when DASHBOARD_PORT=0 lets the system choose one.
  const port = listeningPort ?? (env.DASHBOARD_PORT?.trim() || '4311');
  return { webBaseUrl: configured || `http://127.0.0.1:${port}` };
}
