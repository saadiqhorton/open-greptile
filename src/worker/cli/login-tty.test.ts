import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loginCommand } from './auth.ts';
import type { CliContext } from './context.ts';

const deployment = 'https://opengreptile.example.test';
const typedKey = 'og_typed_key_456';

let configDir: string;
let whoamiAuth: string[];

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'cli-login-tty-'));
  whoamiAuth = [];
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

function makeContext(options: { stdinIsTTY: boolean; answer: string; readStdin?: () => Promise<string> }) {
  const questions: string[] = [];
  const context: CliContext = {
    env: {},
    configDir,
    stdout: () => {},
    stderr: () => {},
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      whoamiAuth.push(new Headers(init?.headers).get('Authorization') ?? '');
      return Response.json({ id: 'owner', email: null, name: 'owner', organizations: [] });
    }) as typeof fetch,
    isTTY: options.stdinIsTTY,
    stdinIsTTY: options.stdinIsTTY,
    readStdin: options.readStdin,
    ask: async (question: string) => {
      questions.push(question);
      return options.answer;
    },
  };
  return { context, questions };
}

describe('login --api-key at a terminal', () => {
  it('CLI-10 login --api-key asks for the key at a terminal and stores it after verification', async () => {
    const { context, questions } = makeContext({ stdinIsTTY: true, answer: `  ${typedKey}  \n` });

    const code = await loginCommand(['--api-key', '--api-base-url', deployment], context);

    expect(code).toBe(0);
    expect(questions).toEqual(['API key: ']);
    expect(whoamiAuth).toEqual([`Bearer ${typedKey}`]);
    expect(JSON.parse(readFileSync(join(configDir, 'credentials.json'), 'utf8'))).toEqual({
      apiKey: typedKey,
      apiBaseUrl: deployment,
    });
  });

  it('CLI-10 login without any key asks for it at a terminal instead of failing', async () => {
    const { context, questions } = makeContext({ stdinIsTTY: true, answer: typedKey });

    const code = await loginCommand(['--api-base-url', deployment], context);

    expect(code).toBe(0);
    expect(questions).toEqual(['API key: ']);
    expect(whoamiAuth).toEqual([`Bearer ${typedKey}`]);
  });

  it('CLI-10 login at a terminal does not ask when --api-key already carries the key', async () => {
    const { context, questions } = makeContext({ stdinIsTTY: true, answer: 'unused' });

    const code = await loginCommand(['--api-key', typedKey, '--api-base-url', deployment], context);

    expect(code).toBe(0);
    expect(questions).toEqual([]);
  });

  it('CLI-10 login --api-key pipes the key from stdin and does not prompt when stdin is not a terminal', async () => {
    const { context, questions } = makeContext({
      stdinIsTTY: false,
      answer: 'unused',
      readStdin: async () => `${typedKey}\n`,
    });

    const code = await loginCommand(['--api-key', '--api-base-url', deployment], context);

    expect(code).toBe(0);
    expect(questions).toEqual([]);
    expect(whoamiAuth).toEqual([`Bearer ${typedKey}`]);
  });
});
