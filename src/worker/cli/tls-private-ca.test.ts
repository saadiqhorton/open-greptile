import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// CLI-14: the CLI reaches a deployment behind a private CA through NODE_EXTRA_CA_CERTS, with TLS validation still on.
const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

let tempDir = '';
let caPath = '';
let server: Server | undefined;
let port = 0;
let configDir = '';

beforeAll(async () => {
  if (!hasOpenssl) return;
  tempDir = mkdtempSync(join(tmpdir(), 'og-cli-tls-'));
  caPath = join(tempDir, 'private-ca.pem');
  const keyPath = join(tempDir, 'key.pem');
  // A self-signed CA certificate that also covers 127.0.0.1, so it can serve as the private trust anchor.
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', caPath, '-days', '2',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE',
  ], { stdio: 'ignore' });
  configDir = join(tempDir, 'config');
  const https = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(caPath) }, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'user_1', email: null, name: 'Private CA', organizations: [] }));
  });
  const listening = Promise.withResolvers<void>();
  https.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  server = https;
  port = (https.address() as { port: number }).port;
  // Trust comes from stored credentials, so the deployment URL is the saved one.
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'credentials.json'), JSON.stringify({ apiKey: 'test-key', apiBaseUrl: `https://127.0.0.1:${port}` }), { mode: 0o600 });
});

afterAll(async () => {
  if (server) await new Promise<void>((done) => server!.close(() => done()));
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

// Async on purpose: the private-CA server lives in this process, so a blocking spawn would starve it.
function runWhoami(extraEnv: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = { ...process.env, OPENGREPTILE_CONFIG_DIR: configDir, ...extraEnv };
  for (const key of ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA']) if (!(key in extraEnv)) delete env[key];
  return new Promise<{ code: number; output: string }>((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', 'src/worker/cli.ts', 'whoami'], { env, timeout: 50_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: stdout + stderr });
    });
  });
}

describe('CLI private certificate authority (CLI-14)', () => {
  it.skipIf(!hasOpenssl)('CLI-14 whoami trusts a private CA named by NODE_EXTRA_CA_CERTS without disabling TLS checks', async () => {
    const result = await runWhoami({ NODE_EXTRA_CA_CERTS: caPath });
    expect(result.code).toBe(0);
    expect(result.output).toContain('Private CA');
  }, 60_000);

  it.skipIf(!hasOpenssl)('CLI-14 whoami refuses the private CA when NODE_EXTRA_CA_CERTS is not set', async () => {
    const result = await runWhoami({});
    expect(result.code).not.toBe(0);
  }, 60_000);

  it.skipIf(!hasOpenssl)('CLI-14 NODE_USE_SYSTEM_CA alone does not disable TLS validation for an untrusted private CA', async () => {
    const result = await runWhoami({ NODE_USE_SYSTEM_CA: '1' });
    expect(result.code).not.toBe(0);
    expect(result.output).not.toContain('Signed in as');
  }, 60_000);
});
