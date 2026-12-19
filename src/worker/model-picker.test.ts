import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listModels, ModelListError, parseAnthropicModels, parseOllamaTags, parseOpenAIModels } from './model-list.ts';
import { anthropicTestKey, ollamaModelNames, openaiTestKey, startSetupMock, type SetupMock } from './testing/setup-mock.ts';
import { startLiveWorker, type LiveWorker } from './testing/live-worker.ts';

describe('model list parsers', () => {
  it('reads Ollama /api/tags names with size and quantization, sorted', () => {
    const models = parseOllamaTags({ models: [
      { name: 'qwen3:8b', model: 'qwen3:8b', details: { parameter_size: '8.2B', quantization_level: 'Q4_K_M' } },
      { name: 'deepseek-v4.1-flash:cloud', model: 'deepseek-v4.1-flash:cloud', remote_host: 'https://ollama.com:443', details: { parameter_size: 'cloud' } },
      { model: 'only-model-field:latest' },
      { name: 'qwen3:8b' },
      { size: 1 },
    ] });
    expect(models).toEqual([
      { id: 'deepseek-v4.1-flash:cloud', detail: 'cloud' },
      { id: 'only-model-field:latest' },
      { id: 'qwen3:8b', detail: '8.2B · Q4_K_M' },
    ]);
    expect(() => parseOllamaTags({ error: 'nope' })).toThrow(ModelListError);
  });

  it('reads OpenAI /v1/models ids and drops models a review cannot use', () => {
    const models = parseOpenAIModels({ object: 'list', data: [
      { id: 'gpt-5', owned_by: 'openai' }, { id: 'text-embedding-3-large', owned_by: 'openai' }, { id: 'whisper-1' }, { id: 'tts-1' },
      { id: 'dall-e-3' }, { id: 'gpt-4o-mini', owned_by: 'system' }, { id: 'omni-moderation-latest' },
    ] });
    expect(models).toEqual([{ id: 'gpt-4o-mini', detail: 'system' }, { id: 'gpt-5', detail: 'openai' }]);
    expect(() => parseOpenAIModels({})).toThrow(ModelListError);
  });

  it('reads Anthropic /v1/models pages, newest first, with the next cursor', () => {
    expect(parseAnthropicModels({ data: [{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }, { id: 'claude-haiku-4-5' }], has_more: true, last_id: 'claude-haiku-4-5' }))
      .toEqual({ models: [{ id: 'claude-opus-5-5', detail: 'Claude Opus 5.5' }, { id: 'claude-haiku-4-5' }], next: 'claude-haiku-4-5' });
    expect(parseAnthropicModels({ data: [], has_more: false, last_id: null })).toEqual({ models: [] });
    expect(() => parseAnthropicModels({ type: 'error' })).toThrow(ModelListError);
  });
});

describe('listModels against mocked providers', () => {
  let mock: SetupMock;
  beforeAll(async () => { mock = await startSetupMock(); });
  afterAll(() => mock.close());

  it('fetches all 45 Ollama models from the address given', async () => {
    const models = await listModels('ollama', {}, { ollamaUrl: mock.origin });
    expect(models).toHaveLength(ollamaModelNames.length);
    expect(models.map((model) => model.id)).toContain('deepseek-v4.1-flash:cloud');
  });

  it('uses the saved OpenAI and Anthropic keys and their base URLs', async () => {
    expect((await listModels('openai', { OPENAI_API_KEY: openaiTestKey, OPENAI_BASE_URL: `${mock.origin}/v1` })).map((model) => model.id)).toEqual(['gpt-5', 'gpt-5-mini']);
    expect((await listModels('anthropic', { ANTHROPIC_API_KEY: anthropicTestKey, ANTHROPIC_BASE_URL: `${mock.origin}/v1` })).map((model) => model.id)).toEqual(['claude-opus-5-5', 'claude-sonnet-4-5']);
  });

  it('explains a rejected key, a missing key, a wrong address and a non-list answer', async () => {
    await expect(listModels('openai', { OPENAI_API_KEY: 'sk-wrong', OPENAI_BASE_URL: `${mock.origin}/v1` })).rejects.toThrow(/rejected the API key \(HTTP 401\)/);
    await expect(listModels('anthropic', {})).rejects.toThrow(/Save the Anthropic API key first/);
    await expect(listModels('ollama', {}, { ollamaUrl: 'http://127.0.0.1:1' })).rejects.toThrow(/Could not reach the Ollama server at http:\/\/127.0.0.1:1/);
    await expect(listModels('ollama', {}, { ollamaUrl: `${mock.origin}/nothing-here` })).rejects.toThrow(/HTTP 404/);
    await expect(listModels('ollama', {}, { ollamaUrl: 'file:///etc/passwd' })).rejects.toThrow(/must start with http/);
  });
});

describe('Setup with an owner-style .env (regression)', () => {
  let mock: SetupMock;
  let worker: LiveWorker;
  beforeAll(async () => {
    mock = await startSetupMock();
    // The owner's .env set exactly these three; the page locked the whole model form and Save failed.
    worker = await startLiveWorker({ envFile: `MODEL_PROVIDER=ollama\nOLLAMA_URL=${mock.origin}\nOLLAMA_MODEL=deepseek-v4.1-flash:cloud\n` });
  }, 30_000);
  afterAll(async () => {
    await worker?.stop();
    await mock?.close();
  });

  it('marks only those three fields as set in .env, and names them in the warning list', async () => {
    const status = JSON.parse((await worker.call('/api/setup')).body);
    expect(status.model.provider).toEqual({ value: 'ollama', source: 'env' });
    expect(status.model.ollamaUrl).toEqual({ value: mock.origin, source: 'env' });
    expect(status.model.ollamaModel).toEqual({ value: 'deepseek-v4.1-flash:cloud', source: 'env' });
    for (const other of ['openaiModel', 'openaiKey', 'anthropicModel', 'anthropicKey']) expect(status.model[other].source).toBeNull();
    expect(status.envOverrides).toEqual({ model: ['MODEL_PROVIDER', 'OLLAMA_URL', 'OLLAMA_MODEL'], github: [], convex: [] });
  });

  it('saves the form unchanged instead of failing, and refuses only a real change to a locked value', async () => {
    const same = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'ollama', ollamaUrl: `${mock.origin}/`, model: 'deepseek-v4.1-flash:cloud' } });
    expect(same.status).toBe(200);
    const changed = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'ollama', ollamaUrl: mock.origin, model: 'qwen3:8b' } });
    expect(changed.status).toBe(409);
    expect(JSON.parse(changed.body).message).toContain('OLLAMA_MODEL is set in the environment');
  });

  it('lists the Ollama models through the worker', async () => {
    const reply = await worker.call('/api/setup/models', { json: { provider: 'ollama', ollamaUrl: mock.origin } });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body).models).toHaveLength(ollamaModelNames.length);
  });
});

describe('model list endpoint', () => {
  let mock: SetupMock;
  let worker: LiveWorker;
  beforeAll(async () => {
    mock = await startSetupMock();
    worker = await startLiveWorker({ env: { OPENAI_BASE_URL: `${mock.origin}/v1`, ANTHROPIC_BASE_URL: `${mock.origin}/v1` } });
  }, 30_000);
  afterAll(async () => {
    await worker?.stop();
    await mock?.close();
  });

  it('needs a session', async () => {
    expect((await worker.call('/api/setup/models', { json: { provider: 'ollama' }, cookie: null })).status).toBe(401);
  });

  it('never returns the API key, and keeps the key in the worker', async () => {
    expect((await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'openai', apiKey: openaiTestKey, model: 'gpt-5-mini' } })).status).toBe(200);
    const reply = await worker.call('/api/setup/models', { json: { provider: 'openai' } });
    expect(reply.status).toBe(200);
    expect(reply.body).not.toContain(openaiTestKey);
    expect(JSON.parse(reply.body).models.map((model: { id: string }) => model.id)).toEqual(['gpt-5', 'gpt-5-mini']);
    expect((await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'anthropic', apiKey: 'sk-ant-wrong-key-0123456789', model: 'claude-sonnet-4-5' } })).status).toBe(200);
    const rejected = await worker.call('/api/setup/models', { json: { provider: 'anthropic' } });
    expect(rejected.status).toBe(502);
    expect(rejected.body).not.toContain('sk-ant-wrong-key');
    expect(JSON.parse(rejected.body).message).toContain('rejected the API key');
  });

  it('reports an unreachable Ollama address in plain language', async () => {
    const reply = await worker.call('/api/setup/models', { json: { provider: 'ollama', ollamaUrl: 'http://127.0.0.1:1' } });
    expect(reply.status).toBe(502);
    expect(JSON.parse(reply.body).message).toMatch(/Could not reach the Ollama server/);
  });
});
