/**
 * The models a provider offers, fetched by the worker (the browser may not reach a
 * LAN address such as an Ollama server on 192.168.x.x, and must never hold the key).
 *
 * - Ollama:    GET {OLLAMA_URL}/api/tags        → { models: [{ name, details: { parameter_size } }] }
 * - OpenAI:    GET {base}/models (Bearer key)   → { data: [{ id, owned_by }] }
 * - Anthropic: GET {base}/models?limit=1000 (x-api-key, anthropic-version)
 *                                              → { data: [{ id, display_name }], has_more, last_id }
 *
 * - OpenAI-compatible (LM Studio, llama.cpp, vLLM): GET {base URL}/models, Bearer key only when one is set
 *                                              → { object: 'list', data: [{ id }] } (llama.cpp may add models: [{ model }])
 * - OpenCode (Zen or Go): GET https://opencode.ai/inference[/go]/v1/models, with that plan's key → { data: [{ id, name, type: 'chat' | 'image' | … }] }
 *
 * {base} is OPENAI_BASE_URL / ANTHROPIC_BASE_URL, else the public API (both end in /v1).
 * Nothing returned from here contains a key.
 */

import { compatibleBaseUrl, compatibleBaseUrlHint, opencodeCredentials, opencodeModelsUrl } from './config-schema.ts';

export interface ModelOption {
  id: string;
  /** A short human note: size, display name or owner. */
  detail?: string;
}

export class ModelListError extends Error {}

type Env = Record<string, string | undefined>;
const timeoutMs = 8_000;
const maxModels = 2_000;

function text(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function unique(models: ModelOption[]) {
  const seen = new Set<string>();
  return models.filter((model) => !seen.has(model.id) && seen.add(model.id)).slice(0, maxModels);
}

export function parseOllamaTags(body: unknown): ModelOption[] {
  const models = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) throw new ModelListError('The Ollama server answered, but not with a model list (/api/tags had no "models").');
  return unique(models.flatMap((item) => {
    const entry = item as { name?: unknown; model?: unknown; details?: { parameter_size?: unknown; quantization_level?: unknown }; remote_host?: unknown };
    const id = text(entry?.name) ?? text(entry?.model);
    if (!id) return [];
    const parts = [text(entry.details?.parameter_size), text(entry.details?.quantization_level), text(entry.remote_host) ? 'cloud' : undefined];
    const detail = [...new Set(parts.filter(Boolean))].join(' · ');
    return [{ id, ...(detail ? { detail } : {}) }];
  })).sort((a, b) => a.id.localeCompare(b.id));
}

/** Models the review call cannot use (embeddings, audio, images, moderation) are left out. */
const notForReviews = /(embedding|whisper|tts|dall-e|moderation|transcribe|audio|realtime|image|search-preview|davinci|babbage)/i;

export function parseOpenAIModels(body: unknown): ModelOption[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new ModelListError('OpenAI answered, but not with a model list ("data" was missing).');
  return unique(data.flatMap((item) => {
    const entry = item as { id?: unknown; owned_by?: unknown };
    const id = text(entry?.id);
    if (!id || notForReviews.test(id)) return [];
    const owner = text(entry.owned_by);
    return [{ id, ...(owner ? { detail: owner } : {}) }];
  })).sort((a, b) => a.id.localeCompare(b.id));
}

export function parseAnthropicModels(body: unknown): { models: ModelOption[]; next?: string } {
  const page = body as { data?: unknown; has_more?: unknown; last_id?: unknown } | null;
  if (!Array.isArray(page?.data)) throw new ModelListError('Anthropic answered, but not with a model list ("data" was missing).');
  const models = page.data.flatMap((item) => {
    const entry = item as { id?: unknown; display_name?: unknown };
    const id = text(entry?.id);
    if (!id) return [];
    const name = text(entry.display_name);
    return [{ id, ...(name ? { detail: name } : {}) }];
  });
  // Anthropic lists the newest first; that order is kept.
  return { models, ...(page.has_more === true && text(page.last_id) ? { next: text(page.last_id) } : {}) };
}

/** The common OpenAI list form, with llama.cpp's extra "models" array as a fallback. */
export function parseCompatibleModels(body: unknown): ModelOption[] {
  const record = body as { data?: unknown; models?: unknown } | null;
  const entries = Array.isArray(record?.data) ? record.data : Array.isArray(record?.models) ? record.models : undefined;
  if (!entries) {
    throw new ModelListError('The server answered /models, but not in a shape this worker recognises (expected {"data":[{"id":…}]}). Type the model name instead.');
  }
  return unique(entries.flatMap((item) => {
    const entry = item as { id?: unknown; model?: unknown; name?: unknown; owned_by?: unknown };
    const id = text(entry?.id) ?? text(entry?.model) ?? text(entry?.name);
    if (!id) return [];
    const owner = text(entry.owned_by);
    return [{ id, ...(owner ? { detail: owner } : {}) }];
  })).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * OpenCode's list carries every model type (chat, image, embedding, speech…); only chat
 * models can review. Free models only work inside the OpenCode app, so they are left out
 * (opencode.ai/docs/zen: "Free-tier chat models require OpenCode"); a typed name still works.
 */
export function parseOpenCodeModels(body: unknown): ModelOption[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new ModelListError('OpenCode answered, but not with a model list ("data" was missing).');
  return unique(data.flatMap((item) => {
    const entry = item as { id?: unknown; name?: unknown; type?: unknown };
    const id = text(entry?.id);
    if (!id || (entry.type !== undefined && entry.type !== 'chat')) return [];
    if (/-free$/.test(id) || id === 'big-pickle') return [];
    const name = text(entry.name);
    return [{ id, ...(name ? { detail: name } : {}) }];
  })).sort((a, b) => a.id.localeCompare(b.id));
}

async function getJson(url: string, headers: Record<string, string>, what: string) {
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json', ...headers }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new ModelListError(`${what} did not answer within ${timeoutMs / 1000} seconds. Check the address, and that this worker can reach it.`);
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    throw new ModelListError(`Could not reach ${what}${cause ? ` (${cause})` : ''}. Check the address, and that this worker can reach it.`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new ModelListError(`${what} rejected the API key (HTTP ${response.status}). Paste the key again and save it.`);
  }
  if (!response.ok) throw new ModelListError(`${what} answered HTTP ${response.status} instead of a model list.`);
  try {
    return await response.json() as unknown;
  } catch {
    throw new ModelListError(`${what} answered, but not with JSON. Is this the right address?`);
  }
}

function base(value: string | undefined, fallback: string) {
  return (value?.trim() || fallback).replace(/\/+$/, '');
}

export function validProviderUrl(value: string) {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

export async function listModels(provider: 'ollama' | 'openai' | 'anthropic' | 'openai-compatible' | 'opencode', env: Env, options: { ollamaUrl?: string; baseUrl?: string; plan?: 'paygo' | 'go' } = {}): Promise<ModelOption[]> {
  if (provider === 'opencode') {
    const plan = options.plan ?? (env.OPENCODE_PLAN === 'go' ? 'go' : 'paygo');
    const { key } = opencodeCredentials(env, plan);
    return parseOpenCodeModels(await getJson(opencodeModelsUrl(env, plan), key ? { authorization: `Bearer ${key}` } : {}, 'OpenCode'));
  }
  if (provider === 'openai-compatible') {
    const address = compatibleBaseUrl(options.baseUrl || env.OPENAI_COMPATIBLE_BASE_URL);
    if (!address) throw new ModelListError('Enter the server\'s base URL, starting with http:// or https://, for example http://192.168.1.50:1234/v1.');
    const key = env.OPENAI_COMPATIBLE_API_KEY;
    try {
      return parseCompatibleModels(await getJson(`${address}/models`, key ? { authorization: `Bearer ${key}` } : {}, `the server at ${address}`));
    } catch (error) {
      const hint = compatibleBaseUrlHint(address);
      if (error instanceof ModelListError && hint && /HTTP 404/.test(error.message)) throw new ModelListError(`${error.message} ${hint}`);
      throw error;
    }
  }
  if (provider === 'ollama') {
    const address = base(options.ollamaUrl || env.OLLAMA_URL, 'http://127.0.0.1:11434');
    if (!validProviderUrl(address)) throw new ModelListError('The Ollama address must start with http:// or https://, like http://192.168.1.100:11434.');
    return parseOllamaTags(await getJson(`${address}/api/tags`, {}, `the Ollama server at ${address}`));
  }
  if (provider === 'openai') {
    const key = env.OPENAI_API_KEY;
    if (!key) throw new ModelListError('Save the OpenAI API key first, then refresh. You can still type a model name.');
    return parseOpenAIModels(await getJson(`${base(env.OPENAI_BASE_URL, 'https://api.openai.com/v1')}/models`, { authorization: `Bearer ${key}` }, 'OpenAI'));
  }
  const key = env.ANTHROPIC_API_KEY;
  if (!key) throw new ModelListError('Save the Anthropic API key first, then refresh. You can still type a model name.');
  const root = base(env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com/v1');
  const models: ModelOption[] = [];
  let after: string | undefined;
  for (let page = 0; page < 5; page++) {
    const url = `${root}/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`;
    const parsed = parseAnthropicModels(await getJson(url, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, 'Anthropic'));
    models.push(...parsed.models);
    if (!parsed.next) break;
    after = parsed.next;
  }
  return unique(models);
}
