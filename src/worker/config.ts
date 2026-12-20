import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  coordinatorConfig, githubConfig, parseProviderName, parseReviewMode, providerFromEnv, providerLabels, providerNames as providerIds,
} from './config-schema.ts';
import { resolveDataDir, SettingsStore } from './settings-store.ts';
import type { Mode, ProviderName } from './types.ts';

export const dataDir = resolveDataDir();
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

/**
 * The Setup page's settings, applied to process.env before anything below reads
 * it. Variables already in the environment (.env) win.
 */
export const settings = new SettingsStore(process.env, dataDir);
if (settings.error) console.error(settings.error);

export const providerNames: ProviderName[] = [...providerIds];

// The subscription agents are probed once: the probe spawns their CLIs.
const agentAvailable = {
  'codex-agent': agentReady(process.env.CODEX_BIN ?? 'codex', ['login', 'status'], /Logged in using ChatGPT|Logged in using API key/i),
  'claude-code': agentReady(process.env.CLAUDE_BIN ?? 'claude', ['auth', 'status'], /logged in|authenticated/i),
};

function providerList() {
  return providerNames.map((id) => ({
    id,
    label: providerLabels[id],
    available: id === 'ollama' || (id === 'openai' && !!process.env.OPENAI_API_KEY) ||
      (id === 'anthropic' && !!process.env.ANTHROPIC_API_KEY && !!process.env.ANTHROPIC_MODEL) ||
      (id === 'openai-compatible' && !!providerFromEnv('openai-compatible', process.env)) ||
      (id === 'opencode' && !!providerFromEnv('opencode', process.env)) ||
      (id === 'codex-agent' && agentAvailable['codex-agent']) ||
      (id === 'claude-code' && agentAvailable['claude-code']),
  }));
}

// `let` exports are live bindings: every importer sees the values reloadConfig() sets.
export let mode: Mode = parseReviewMode(process.env.REVIEW_MODE);
/** Throws a plain, readable Error for an unknown value instead of a raw ZodError. */
export let defaultProvider = parseProviderName(process.env.MODEL_PROVIDER);
export let providers = providerList();
export let coordinator = coordinatorConfig(process.env);
export let github = githubConfig(process.env);

/** Re-reads the configuration after the Setup page changed it; no restart needed. */
export function reloadConfig() {
  mode = parseReviewMode(process.env.REVIEW_MODE);
  defaultProvider = parseProviderName(process.env.MODEL_PROVIDER);
  providers = providerList();
  coordinator = coordinatorConfig(process.env);
  github = githubConfig(process.env);
}

export function getProvider(name: ProviderName) {
  const provider = providerFromEnv(name, process.env);
  if (provider) return provider;
  throw new Error('provider_unavailable');
}

function agentReady(binary: string, args: string[], authenticated: RegExp) {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 && authenticated.test(result.stdout);
}
