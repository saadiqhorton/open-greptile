import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import type { Mode, ProviderName } from './types.ts';

export const dataDir = resolve(process.env.DATA_DIR ?? (process.argv.includes('--demo') ? '.data/demo' : '.data'));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

export const mode: Mode = process.env.REVIEW_MODE === 'automatic' ? 'automatic' : 'preview';
export const defaultProvider = z.enum(['ollama', 'openai', 'anthropic', 'codex-agent', 'claude-code']).parse(process.env.MODEL_PROVIDER ?? 'ollama');
export const providerNames: ProviderName[] = ['ollama', 'openai', 'anthropic', 'codex-agent', 'claude-code'];
export const providers = providerNames.map((id) => ({
  id,
  label: { ollama: 'Ollama', openai: 'OpenAI API', anthropic: 'Anthropic API', 'codex-agent': 'Codex (ChatGPT subscription)', 'claude-code': 'Claude Code' }[id],
  available: id === 'ollama' || (id === 'openai' && !!process.env.OPENAI_API_KEY) ||
    (id === 'anthropic' && !!process.env.ANTHROPIC_API_KEY && !!process.env.ANTHROPIC_MODEL) ||
    (id === 'codex-agent' && agentReady(process.env.CODEX_BIN ?? 'codex', ['login', 'status'], /Logged in using ChatGPT|Logged in using API key/i)) ||
    (id === 'claude-code' && agentReady(process.env.CLAUDE_BIN ?? 'claude', ['auth', 'status'], /logged in|authenticated/i)),
}));

export function getProvider(name: ProviderName) {
  switch (name) {
    case 'ollama':
      return { kind: 'ollama' as const, model: process.env.OLLAMA_MODEL ?? 'qwen2.5-coder:7b', baseUrl: process.env.OLLAMA_URL };
    case 'openai':
      if (process.env.OPENAI_API_KEY) return { kind: 'openai' as const, model: process.env.OPENAI_MODEL ?? 'gpt-5-mini', apiKey: process.env.OPENAI_API_KEY, baseUrl: process.env.OPENAI_BASE_URL };
      break;
    case 'codex-agent':
      return { kind: 'codex-agent' as const, model: process.env.CODEX_REVIEW_MODEL };
    case 'claude-code':
      return { kind: 'claude-code' as const, model: process.env.CLAUDE_REVIEW_MODEL };
    case 'anthropic':
      if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_MODEL) {
        return { kind: 'anthropic' as const, model: process.env.ANTHROPIC_MODEL, apiKey: process.env.ANTHROPIC_API_KEY, baseUrl: process.env.ANTHROPIC_BASE_URL };
      }
      break;
  }
  throw new Error('provider_unavailable');
}

export const coordinator = z.object({
  url: z.url(),
  token: z.string().min(32),
}).safeParse({ url: process.env.CONVEX_SITE_URL, token: process.env.WORKER_TOKEN });

export const github = z.object({
  appId: z.coerce.number().int().positive(),
  installationId: z.coerce.number().int().positive(),
  privateKeyFile: z.string().min(1),
}).safeParse({
  appId: process.env.GITHUB_APP_ID,
  installationId: process.env.GITHUB_INSTALLATION_ID,
  privateKeyFile: process.env.GITHUB_PRIVATE_KEY_FILE,
});

function agentReady(binary: string, args: string[], authenticated: RegExp) {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 && authenticated.test(result.stdout);
}
