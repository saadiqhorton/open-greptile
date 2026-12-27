import { describe, expect, it } from 'vitest';
import { DEPLOYMENT_DISCOVERY_PATH, deploymentDiscovery } from './deployment-discovery.ts';

describe('deployment discovery', () => {
  it('DEPL-19 returns webBaseUrl at the well-known path', () => {
    expect(DEPLOYMENT_DISCOVERY_PATH).toBe('/.well-known/opengreptile-deployment');
    expect(deploymentDiscovery({ PUBLIC_URL: 'https://reviews.example.com/' })).toEqual({
      webBaseUrl: 'https://reviews.example.com',
    });
    expect(deploymentDiscovery({ DASHBOARD_ALLOWED_HOSTS: 'dashboard.example.com' })).toEqual({
      webBaseUrl: 'https://dashboard.example.com',
    });
    expect(deploymentDiscovery({ DASHBOARD_PORT: '4312' })).toEqual({ webBaseUrl: 'http://127.0.0.1:4312' });
    expect(deploymentDiscovery({})).toEqual({ webBaseUrl: 'http://127.0.0.1:4311' });
  });
});
