import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  coordinatorConfig, githubConfig, parseProviderName, parseReviewMode, providerFromEnv, providerLabels, providerNames as providerIds,
} from './config-schema.ts';
import type { Mode, ProviderName } from './types.ts';

export const dataDir = resolve(process.env.DATA_DIR ?? (process.argv.includes('--demo') ? '.data/demo' : '.data'));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

export const mode: Mode = parseReviewMode(process.env.REVIEW_MODE);
/** Throws a plain, readable Error for an unknown value instead of a raw ZodError. */
export const defaultProvider = parseProviderName(process.env.MODEL_PROVIDER);
export const providerNames: ProviderName[] = [...providerIds];
export const providers = providerNames.map((id) => ({
  id,
  label: providerLabels[id],
  available: id === 'ollama' || (id === 'openai' && !!process.env.OPENAI_API_KEY) ||
    (id === 'anthropic' && !!process.env.ANTHROPIC_API_KEY && !!process.env.ANTHROPIC_MODEL) ||
    (id === 'codex-agent' && agentReady(process.env.CODEX_BIN ?? 'codex', ['login', 'status'], /Logged in using ChatGPT|Logged in using API key/i)) ||
    (id === 'claude-code' && agentReady(process.env.CLAUDE_BIN ?? 'claude', ['auth', 'status'], /logged in|authenticated/i)),
}));

export function getProvider(name: ProviderName) {
  const provider = providerFromEnv(name, process.env);
  if (provider) return provider;
  throw new Error('provider_unavailable');
}

export const coordinator = coordinatorConfig(process.env);

export const github = githubConfig(process.env);

function agentReady(binary: string, args: string[], authenticated: RegExp) {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 && authenticated.test(result.stdout);
}
