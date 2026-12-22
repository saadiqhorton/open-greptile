import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * The configuration vocabulary, with no import-time side effects.
 *
 * `config.ts` reads the environment once at import, creates the data directory
 * and probes the subscription agents. The checks that must explain a broken
 * configuration (the doctor, and the friendly `MODEL_PROVIDER` error) need the
 * same names and rules without those side effects, so they live here.
 */

export const providerNames = ['ollama', 'openai', 'anthropic', 'openai-compatible', 'opencode', 'codex-agent', 'claude-code'] as const;
export type ProviderId = (typeof providerNames)[number];

export const providerLabels: Record<ProviderId, string> = {
  ollama: 'Ollama',
  openai: 'OpenAI API',
  anthropic: 'Anthropic API',
  'openai-compatible': 'OpenAI-compatible server',
  opencode: 'OpenCode',
  'codex-agent': 'Codex (ChatGPT subscription)',
  'claude-code': 'Claude Code',
};

export const reviewModes = ['preview', 'automatic'] as const;
export type ReviewMode = (typeof reviewModes)[number];

/**
 * The provider the worker reviews with. An unknown value is a configuration
 * mistake, not a crash: the message names the variable, the value and the
 * accepted values, and every caller can print it as-is.
 */
export function parseProviderName(value: string | undefined): ProviderId {
  const name = (value ?? '').trim() || 'ollama';
  if (!(providerNames as readonly string[]).includes(name)) {
    throw new Error(
      `MODEL_PROVIDER is ${JSON.stringify(value)}, which is not a provider. ` +
      `Set it to one of: ${providerNames.join(', ')}.`,
    );
  }
  return name as ProviderId;
}

export function parseReviewMode(value: string | undefined): ReviewMode {
  return value === 'automatic' ? 'automatic' : 'preview';
}

/**
 * REVIEW_BATCH_WORKERS: model calls a review runs at once (1-8, default 6). Wall time
 * is rounds of calls, so parallel small batches are the main lever on large PRs.
 */
export function parseReviewBatchWorkers(value: string | undefined): number {
  const raw = value?.trim() || '6';
  const workers = Number(raw);
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 8) {
    throw new Error('REVIEW_BATCH_WORKERS must be an integer from 1 to 8.');
  }
  return workers;
}

/**
 * REVIEW_BATCH_CHARS: most changed-line characters per model call, or undefined for the
 * engine's 8,000. Larger batches make a reasoning model think disproportionately longer.
 */
export function parseReviewBatchChars(value: string | undefined): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const chars = Number(raw);
  if (!Number.isSafeInteger(chars) || chars < 2_000 || chars > 200_000) {
    throw new Error('REVIEW_BATCH_CHARS must be an integer from 2000 to 200000.');
  }
  return chars;
}

const reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'max'] as const;

/**
 * REVIEW_REASONING_EFFORT, or `fallback` when it is unset. `default` sends nothing and
 * leaves the provider's own default, which for DeepSeek on OpenCode Go is high effort.
 */
export function parseReasoningEffort(value: string | undefined, fallback?: (typeof reasoningEfforts)[number]) {
  const raw = value?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === 'default') return undefined;
  if (!(reasoningEfforts as readonly string[]).includes(raw)) {
    throw new Error(`REVIEW_REASONING_EFFORT must be one of ${reasoningEfforts.join(', ')} or default.`);
  }
  return raw as (typeof reasoningEfforts)[number];
}

/** REVIEW_MAX_OUTPUT_TOKENS: reasoning plus answer tokens one model call may produce. */
export function parseMaxOutputTokens(value: string | undefined, fallback?: number): number | undefined {
  const raw = value?.trim();
  if (!raw) return fallback;
  const tokens = Number(raw);
  if (!Number.isSafeInteger(tokens) || tokens < 1_000 || tokens > 200_000) {
    throw new Error('REVIEW_MAX_OUTPUT_TOKENS must be an integer from 1000 to 200000.');
  }
  return tokens;
}

/**
 * One OpenCode session for the life of this worker process. Go routes and caches by
 * x-opencode-session, and a session's first request waits far longer than later ones,
 * so a new id per review paid that cost on every review.
 */
const opencodeSession = randomUUID();

export const coordinatorSchema = z.object({
  url: z.url(),
  token: z.string().min(32),
});

export const githubSchema = z.object({
  appId: z.coerce.number().int().positive(),
  installationId: z.coerce.number().int().positive(),
  privateKeyFile: z.string().min(1),
});

export type CoordinatorConfig = z.infer<typeof coordinatorSchema>;
export type GithubConfig = z.infer<typeof githubSchema>;

export const coordinatorConfig = (env: Record<string, string | undefined>) => coordinatorSchema.safeParse({
  url: env.CONVEX_SITE_URL,
  token: env.WORKER_TOKEN,
});

function baseUrl(value: string | undefined, fallback: string) {
  return (value?.trim() || fallback).replace(/\/+$/, '');
}

/** GitHub's REST API. Overridable for GitHub Enterprise Server, and for tests. */
export const githubApiUrl = (env: Record<string, string | undefined>) => baseUrl(env.GITHUB_API_URL, 'https://api.github.com');
/** GitHub's web origin, where the App manifest form is posted and the App is installed. */
export const githubWebUrl = (env: Record<string, string | undefined>) => baseUrl(env.GITHUB_URL, 'https://github.com');
/** Convex's management API (projects, deployments, deploy keys). */
export const convexManagementUrl = (env: Record<string, string | undefined>) => baseUrl(env.CONVEX_MANAGEMENT_API_URL, 'https://api.convex.dev/v1');

export const githubConfig = (env: Record<string, string | undefined>) => githubSchema.safeParse({
  appId: env.GITHUB_APP_ID,
  installationId: env.GITHUB_INSTALLATION_ID,
  privateKeyFile: env.GITHUB_PRIVATE_KEY_FILE,
});

/**
 * The variables a provider cannot work without, with the defaults the worker
 * already applies for the rest.
 *
 * `ANTHROPIC_MODEL` is included because the worker treats a key without a model
 * as an unavailable provider (see `getProvider`), even though the README calls
 * the model optional. `OLLAMA_MODEL`, `OPENAI_MODEL`, `CODEX_BIN` and
 * `CLAUDE_BIN` all have defaults, so their absence is not a configuration error.
 */
export function requiredProviderEnv(provider: ProviderId, env: Record<string, string | undefined> = {}): string[] {
  switch (provider) {
    case 'ollama':
    case 'codex-agent':
    case 'claude-code':
      return [];
    case 'openai':
      return ['OPENAI_API_KEY'];
    case 'anthropic':
      return ['ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL'];
    case 'openai-compatible':
      return ['OPENAI_COMPATIBLE_BASE_URL', 'OPENAI_COMPATIBLE_MODEL'];
    case 'opencode':
      return env.OPENCODE_PLAN === 'go' ? ['OPENCODE_GO_API_KEY', 'OPENCODE_GO_MODEL'] : ['OPENCODE_API_KEY', 'OPENCODE_MODEL'];
  }
}

/** Every variable the worker itself needs, whatever the provider is. */
export const requiredWorkerEnv = [
  'CONVEX_SITE_URL',
  'WORKER_TOKEN',
  'GITHUB_APP_ID',
  'GITHUB_INSTALLATION_ID',
  'GITHUB_PRIVATE_KEY_FILE',
  'GITHUB_BOT_LOGIN',
  'GITHUB_WEBHOOK_SECRET',
] as const;

/**
 * A webhook secret has to be long enough that guessing it is not the weak link.
 * The README suggests `openssl rand -hex 32` (64 characters); 32 is the floor.
 */
export const minimumWebhookSecretLength = 32;

/**
 * The provider configuration a review call needs, from the environment. It is
 * the same mapping `getProvider` uses; keeping it here lets the doctor build the
 * provider without importing the worker's import-time side effects.
 * Returns undefined when the provider is not usable with this environment.
 */
export function providerFromEnv(
  name: ProviderId,
  env: Record<string, string | undefined>,
): import('../review/types.ts').Provider | undefined {
  switch (name) {
    case 'ollama':
      return { kind: 'ollama', model: defaultModel('ollama', env), baseUrl: env.OLLAMA_URL };
    case 'openai':
      if (env.OPENAI_API_KEY) {
        return {
          kind: 'openai', model: defaultModel('openai', env), apiKey: env.OPENAI_API_KEY, baseUrl: env.OPENAI_BASE_URL,
          // Only when set: non-reasoning OpenAI models reject a reasoning effort.
          ...limits(parseReasoningEffort(env.REVIEW_REASONING_EFFORT), parseMaxOutputTokens(env.REVIEW_MAX_OUTPUT_TOKENS), hostedStallMs),
        };
      }
      return undefined;
    case 'anthropic':
      if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_MODEL) {
        return { kind: 'anthropic', model: env.ANTHROPIC_MODEL, apiKey: env.ANTHROPIC_API_KEY, baseUrl: env.ANTHROPIC_BASE_URL, stallMs: hostedStallMs };
      }
      return undefined;
    case 'openai-compatible': {
      const baseUrl = compatibleBaseUrl(env.OPENAI_COMPATIBLE_BASE_URL);
      const model = env.OPENAI_COMPATIBLE_MODEL?.trim();
      if (!baseUrl || !model) return undefined;
      return {
        kind: 'openai-compatible', model, baseUrl, ...(env.OPENAI_COMPATIBLE_API_KEY ? { apiKey: env.OPENAI_COMPATIBLE_API_KEY } : {}),
        // Only when set: a local server may not know reasoning_effort, and a fixed max_tokens
        // can exceed a small context window.
        ...limits(parseReasoningEffort(env.REVIEW_REASONING_EFFORT), parseMaxOutputTokens(env.REVIEW_MAX_OUTPUT_TOKENS)),
      };
    }
    case 'opencode': {
      // OpenCode (Zen or Go) speaks OpenAI Chat Completions for every paid text model, so it reuses that path.
      const { key, model } = opencodeCredentials(env);
      if (!key || !model) return undefined;
      // OpenCode Go asks clients for their own user agent and a stable x-opencode-session
      // (opencode.ai/docs/go) so it can route and cache requests together.
      // Its DeepSeek models think at high effort when no effort is sent: a measured
      // review call spent 11,445 of 11,640 output tokens thinking (65 s); at low it took 17 s.
      return {
        kind: 'openai-compatible', model, baseUrl: opencodeBaseUrl(env), apiKey: key,
        headers: { 'user-agent': 'open-greptile', 'x-opencode-session': opencodeSession },
        // Thinking length varies widely between calls (2,780 to 6,446 tokens for the same input), and a
        // review waits for its slowest call. A call that thinks to the provider's 64K ceiling took about
        // 5.5 minutes; this cap ends it after about 2, and modelRequest resends it without thinking.
        ...limits(parseReasoningEffort(env.REVIEW_REASONING_EFFORT, 'low'), parseMaxOutputTokens(env.REVIEW_MAX_OUTPUT_TOKENS, 24_000), hostedStallMs),
      };
    }
    case 'codex-agent':
      return { kind: 'codex-agent', model: env.CODEX_REVIEW_MODEL };
    case 'claude-code':
      return { kind: 'claude-code', model: env.CLAUDE_REVIEW_MODEL };
  }
}

function limits(reasoningEffort: ReturnType<typeof parseReasoningEffort>, maxOutputTokens: number | undefined, stallMs?: number) {
  return { ...(reasoningEffort ? { reasoningEffort } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}), ...(stallMs ? { stallMs } : {}) };
}

/**
 * Hosted APIs start streaming within seconds, so 90 s of silence means the request is
 * stuck in the provider's queue; resending it usually starts at once. Before this a
 * stuck call held its review for the whole 480 s budget, then the whole review reran.
 */
const hostedStallMs = 90_000;

/**
 * An OpenAI-compatible base URL, normalised: http or https only, no credentials,
 * no trailing slash. Returns undefined when it is not usable.
 */
export function compatibleBaseUrl(value: string | undefined) {
  const text = value?.trim();
  if (!text) return undefined;
  try {
    const url = new URL(text);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) return undefined;
    return url.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

/**
 * OpenCode's OpenAI Chat Completions base (opencode.ai/docs/console/harnesses, "Base URLs"):
 * Zen (pay as you go) https://opencode.ai/inference, Go (subscription) https://opencode.ai/inference/go,
 * each followed by /openai/v1. OPENCODE_BASE_URL overrides it (tests, or a future address).
 */
export const opencodeBaseUrls = {
  paygo: 'https://opencode.ai/inference/openai/v1',
  go: 'https://opencode.ai/inference/go/openai/v1',
} as const;

/**
 * Zen and Go each keep their own key and model: OPENCODE_API_KEY / OPENCODE_MODEL for Zen,
 * OPENCODE_GO_API_KEY / OPENCODE_GO_MODEL for Go.
 */
export function opencodeCredentials(env: Record<string, string | undefined>, plan = env.OPENCODE_PLAN) {
  return plan === 'go'
    ? { key: env.OPENCODE_GO_API_KEY, model: env.OPENCODE_GO_MODEL?.trim() }
    : { key: env.OPENCODE_API_KEY, model: env.OPENCODE_MODEL?.trim() };
}

/**
 * The documented model list for each plan (opencode.ai/docs/zen and /docs/go):
 * https://opencode.ai/inference/v1/models and https://opencode.ai/inference/go/v1/models.
 * With OPENCODE_BASE_URL set (tests), the list is <that base>/models.
 */
export function opencodeModelsUrl(env: Record<string, string | undefined>, plan = env.OPENCODE_PLAN) {
  const override = compatibleBaseUrl(env.OPENCODE_BASE_URL);
  if (override) return `${override}/models`;
  return plan === 'go' ? 'https://opencode.ai/inference/go/v1/models' : 'https://opencode.ai/inference/v1/models';
}

export function opencodeBaseUrl(env: Record<string, string | undefined>, plan = env.OPENCODE_PLAN) {
  return compatibleBaseUrl(env.OPENCODE_BASE_URL) ?? (plan === 'go' ? opencodeBaseUrls.go : opencodeBaseUrls.paygo);
}

/** Most servers serve the API under /v1; a URL without it usually answers 404. */
export function compatibleBaseUrlHint(url: string) {
  return /\/v1$/.test(new URL(url).pathname) ? undefined
    : 'This address does not end in /v1. Most OpenAI-compatible servers serve the API there: LM Studio http://<host>:1234/v1, llama.cpp http://<host>:8080/v1.';
}

/** The model each provider falls back to when its model variable is unset. */
export function defaultModel(provider: ProviderId, env: Record<string, string | undefined>): string {
  switch (provider) {
    case 'ollama':
      return env.OLLAMA_MODEL?.trim() || 'qwen2.5-coder:7b';
    case 'openai':
      return env.OPENAI_MODEL?.trim() || 'gpt-5-mini';
    case 'anthropic':
      return env.ANTHROPIC_MODEL?.trim() || '(none)';
    case 'openai-compatible':
      return env.OPENAI_COMPATIBLE_MODEL?.trim() || '(none)';
    case 'opencode':
      return opencodeCredentials(env).model || '(none)';
    case 'codex-agent':
      return env.CODEX_REVIEW_MODEL?.trim() || "the subscription's default";
    case 'claude-code':
      return env.CLAUDE_REVIEW_MODEL?.trim() || "the subscription's default";
  }
}
