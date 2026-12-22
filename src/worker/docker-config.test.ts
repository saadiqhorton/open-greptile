// Static drift guard for the Docker smoke test (T03): the compose files, the
// Dockerfile, the smoke script and the worker config must agree on the secret
// path, the env var name, demo mode and the unprivileged user.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
// compose.yaml is the dashboard-only demo run that has to start on a clean
// checkout; compose.live.yaml is the live worker layered on top of it.
const compose = read('compose.yaml');
const live = read('compose.live.yaml');
const override = read('scripts/compose.smoke.yaml');
const script = read('scripts/docker-smoke.sh');
const dockerfile = read('Dockerfile');
const config = read('src/worker/config.ts');
const configSchema = read('src/worker/config-schema.ts');
const main = read('src/worker/main.ts');

describe('docker smoke configuration', () => {
  it('uses one secret path and the env var the worker config reads', () => {
    const envName = 'GITHUB_PRIVATE_KEY_FILE';
    // The variable is read in the pure schema module, which config.ts and the
    // doctor both use, so the worker and its preflight cannot drift.
    expect(configSchema).toContain(`env.${envName}`);
    expect(config).toContain('githubConfig(process.env)');
    const secretPath = live.match(new RegExp(`${envName}: (\\S+)`))?.[1];
    expect(secretPath).toBe('/run/secrets/github_app_key');
    expect(live).toMatch(/secrets:\n\s+- github_app_key/);
    expect(script).toContain(`secret_path=${secretPath}`);
    expect(script).toContain(`export ${envName}=`);
    // compose.yaml takes the host-side source from the same variable.
    expect(compose).toContain('${GITHUB_PRIVATE_KEY_FILE:-./github-app.pem}');
  });

  it('starts the demo run on a clean checkout and keeps the live run in the override', () => {
    // `docker compose up` must not need a .env or a key file: no env_file, no
    // secret attached, and the command fixed to demo mode.
    expect(compose).not.toContain('env_file');
    expect(compose).not.toMatch(/^\s+secrets:$/m);
    expect(compose).toContain('command: ["node", "--experimental-strip-types", "src/worker/main.ts", "--demo"]');
    expect(live).toContain('path: .env');
    expect(live).toContain('command: !reset []');
    // The smoke test's live phase drops .env so it never uses real credentials.
    expect(override).toMatch(/env_file: !reset \[\]/);
  });

  it('runs the worker in demo mode through the entrypoint that main.ts expects', () => {
    expect(main).toContain("process.argv.includes('--demo')");
    expect(main).toContain('process.env.DASHBOARD_HOST');
    expect(compose).toContain('DASHBOARD_HOST: "0.0.0.0"');
    expect(dockerfile).toContain('COPY --chown=node:node --from=build /app/src ./src');
    expect(script).toContain('"demo":true');
  });

  it('serves the worker on the configured host port and runs as node', () => {
    expect(compose).toContain('127.0.0.1:${DASHBOARD_HOST_PORT:-4311}:4311');
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toContain('EXPOSE 4311');
    expect(script).toContain('host_port="${DASHBOARD_HOST_PORT:-4311}"');
    expect(script).toContain('url="http://127.0.0.1:${host_port}"');
    expect(script).toContain('[ "$user" = node ]');
  });
});
