// Keeps docs/self-hosting-secrets.md in step with how compose.live.yaml and
// bin/start-opengreptile.sh actually supply secrets (DEPL-65).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const doc = read('docs/self-hosting-secrets.md');
const live = read('compose.live.yaml');
const start = read('bin/start-opengreptile.sh');

describe('secrets documentation', () => {
  it('DEPL-65 describes the .env env_file path that compose.live.yaml really uses', () => {
    expect(live).toContain('env_file:');
    expect(live).toContain('path: .env');
    expect(live).toContain('required: false');
    expect(doc).toContain('`env_file`');
    expect(doc).toContain('`required: false`');
    expect(start).toContain('.env');
    expect(doc).toContain('bin/start-opengreptile.sh');
  });

  it('DEPL-65 recommends a secrets manager at runtime and mounts the key as a file secret', () => {
    expect(live).toContain('GITHUB_PRIVATE_KEY_FILE: /run/secrets/github_app_key');
    expect(doc).toContain('/run/secrets/github_app_key');
    expect(doc).toContain('secrets manager');
    expect(doc).toContain('Never pass secrets as build arguments');
  });
});
