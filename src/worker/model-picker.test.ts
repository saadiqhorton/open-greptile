import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listModels, ModelListError, parseAnthropicModels, parseOllamaTags, parseOpenAIModels } from './model-list.ts';
import { anthropicTestKey, ollamaModelNames, opencodeTestKey, openaiTestKey, startSetupMock, type SetupMock } from './testing/setup-mock.ts';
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

describe('OpenAI-compatible servers', () => {
  it('normalises the base URL and hints when /v1 is missing', async () => {
    const { compatibleBaseUrl, compatibleBaseUrlHint } = await import('./config-schema.ts');
    expect(compatibleBaseUrl('http://192.168.1.50:1234/v1/')).toBe('http://192.168.1.50:1234/v1');
    expect(compatibleBaseUrl(' http://host:8080/v1 ')).toBe('http://host:8080/v1');
    expect(compatibleBaseUrl('ftp://host/v1')).toBeUndefined();
    expect(compatibleBaseUrl('http://user:pass@host/v1')).toBeUndefined();
    expect(compatibleBaseUrl('http://host/v1?x=1')).toBeUndefined();
    expect(compatibleBaseUrl('not a url')).toBeUndefined();
    expect(compatibleBaseUrlHint('http://192.168.1.50:1234')).toMatch(/does not end in \/v1.*LM Studio http:\/\/<host>:1234\/v1.*llama\.cpp http:\/\/<host>:8080\/v1/);
    expect(compatibleBaseUrlHint('http://192.168.1.50:1234/v1')).toBeUndefined();
  });

  it('parses the {data:[{id}]} list, llama.cpp\'s models array, and refuses an unknown shape', async () => {
    const { parseCompatibleModels } = await import('./model-list.ts');
    expect(parseCompatibleModels({ object: 'list', data: [{ id: 'b-model', owned_by: 'me' }, { id: 'a-model' }, { id: 'a-model' }] }))
      .toEqual([{ id: 'a-model' }, { id: 'b-model', detail: 'me' }]);
    expect(parseCompatibleModels({ models: [{ model: 'gguf/model.gguf', name: 'model' }] })).toEqual([{ id: 'gguf/model.gguf' }]);
    expect(() => parseCompatibleModels({ result: [] })).toThrow(/not in a shape this worker recognises/);
  });

  describe('against the stand-in server', () => {
    let mock: SetupMock;
    beforeAll(async () => { mock = await startSetupMock(); });
    afterAll(() => mock.close());

    it('lists models without a key, sends the key as Bearer when set, and explains a missing /v1', async () => {
      const models = await listModels('openai-compatible', {}, { baseUrl: `${mock.origin}/compat/v1/` });
      expect(models.map((model) => model.id)).toEqual(['llama-3.1-8b-instruct', 'mistral-small-3.2-24b', 'qwen2.5-coder-7b-instruct']);
      expect(mock.compatRequests.at(-1)?.authorization).toBeUndefined();
      await listModels('openai-compatible', { OPENAI_COMPATIBLE_API_KEY: 'local-key-0123456789' }, { baseUrl: `${mock.origin}/compat/v1` });
      expect(mock.compatRequests.at(-1)?.authorization).toBe('Bearer local-key-0123456789');
      await expect(listModels('openai-compatible', {}, { baseUrl: `${mock.origin}/compat` })).rejects.toThrow(/HTTP 404.*does not end in \/v1/);
      await expect(listModels('openai-compatible', {}, { baseUrl: `${mock.origin}/compat-odd/v1` })).rejects.toThrow(/not in a shape/);
      await expect(listModels('openai-compatible', {}, { baseUrl: 'file:///v1' })).rejects.toThrow(/starting with http/);
    });

    it('reviews through Chat Completions with the json_schema response format', async () => {
      const { modelReview } = await import('../review/providers.ts');
      const { fixtureInput } = await import('./doctor-checks.ts');
      const result = await modelReview({ kind: 'openai-compatible', model: 'qwen2.5-coder-7b-instruct', baseUrl: `${mock.origin}/compat/v1` }, fixtureInput(), undefined, { timeoutMs: 10_000 });
      expect(result.findings).toEqual([]);
      const sent = mock.compatRequests.at(-1)!;
      expect(sent.path).toBe('/compat/v1/chat/completions');
      expect(sent.authorization).toBeUndefined();
      expect(sent.body).toMatchObject({ model: 'qwen2.5-coder-7b-instruct', temperature: 0, response_format: { type: 'json_schema', json_schema: { strict: true } } });
    });
  });
});

describe('OpenAI-compatible on the Setup page', () => {
  let mock: SetupMock;
  let worker: LiveWorker;
  beforeAll(async () => {
    mock = await startSetupMock();
    worker = await startLiveWorker();
  }, 30_000);
  afterAll(async () => {
    await worker?.stop();
    await mock?.close();
  });

  it('saves its own settings group, keeps the key write-only, lists models and passes Test', async () => {
    // An OpenAI setting first, to prove the compatible group does not overwrite it.
    expect((await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'openai', apiKey: openaiTestKey, model: 'gpt-5-mini' } })).status).toBe(200);
    const saved = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'openai-compatible', baseUrl: `${mock.origin}/compat/v1/`, apiKey: 'local-key-0123456789', model: 'qwen2.5-coder-7b-instruct' } });
    expect(saved.status).toBe(200);
    expect(saved.body).not.toContain('local-key-0123456789');
    const status = JSON.parse(saved.body);
    expect(status.hint).toBeUndefined();
    expect(status.model).toMatchObject({
      provider: { value: 'openai-compatible' },
      compatibleUrl: { value: `${mock.origin}/compat/v1`, source: 'setup' }, compatibleModel: { value: 'qwen2.5-coder-7b-instruct' }, compatibleKey: { set: true, source: 'setup' },
      openaiModel: { value: 'gpt-5-mini' }, openaiKey: { set: true },
    });
    const list = await worker.call('/api/setup/models', { json: { provider: 'openai-compatible', baseUrl: `${mock.origin}/compat/v1` } });
    expect(list.status).toBe(200);
    expect(list.body).not.toContain('local-key-0123456789');
    expect(JSON.parse(list.body).models).toHaveLength(3);
    expect(mock.compatRequests.at(-1)?.authorization).toBe('Bearer local-key-0123456789');
    const test = await worker.call('/api/setup/model/test', { json: {} });
    expect(JSON.parse(test.body).result).toMatchObject({ ok: true, name: 'model provider' });
    expect(mock.compatRequests.at(-1)?.path).toBe('/compat/v1/chat/completions');
  });

  it('refuses a base URL that is not http or https, and hints at a missing /v1', async () => {
    const ftp = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'openai-compatible', baseUrl: 'ftp://192.168.1.50/v1', model: 'x' } });
    expect(ftp.status).toBe(400);
    expect(JSON.parse(ftp.body).message).toContain('starting with http:// or https://');
    const noV1 = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'openai-compatible', baseUrl: 'http://192.168.1.50:1234', model: 'x' } });
    expect(noV1.status).toBe(200);
    expect(JSON.parse(noV1.body).hint).toContain('does not end in /v1');
  });
});

describe('OpenCode', () => {
  it('keeps only paid chat models from its list', async () => {
    const { parseOpenCodeModels } = await import('./model-list.ts');
    expect(parseOpenCodeModels({ object: 'list', data: [
      { id: 'kimi-k3', name: 'Kimi K3', type: 'chat' }, { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', type: 'chat' },
      { id: 'deepseek-v4.1-flash-free', type: 'chat' }, { id: 'big-pickle', type: 'chat' },
      { id: 'gpt-image-2.5-sunburst', type: 'image' }, { id: 'bge-m3', type: 'embedding' }, { id: 'kokoro-82m', type: 'speech' },
    ] })).toEqual([{ id: 'deepseek-v4.1-flash', detail: 'DeepSeek V4.1 Flash 1214' }, { id: 'kimi-k3', detail: 'Kimi K3' }]);
    expect(() => parseOpenCodeModels({ models: [] })).toThrow(/OpenCode answered, but not with a model list/);
  });

  it('uses the documented base and model-list URLs for Zen and Go, unless overridden', async () => {
    const { opencodeBaseUrl, opencodeModelsUrl } = await import('./config-schema.ts');
    expect(opencodeModelsUrl({})).toBe('https://opencode.ai/inference/v1/models');
    expect(opencodeModelsUrl({ OPENCODE_PLAN: 'go' })).toBe('https://opencode.ai/inference/go/v1/models');
    expect(opencodeModelsUrl({ OPENCODE_BASE_URL: 'http://127.0.0.1:9/oc/openai/v1' }, 'go')).toBe('http://127.0.0.1:9/oc/openai/v1/models');
    expect(opencodeBaseUrl({})).toBe('https://opencode.ai/inference/openai/v1');
    expect(opencodeBaseUrl({ OPENCODE_PLAN: 'go' })).toBe('https://opencode.ai/inference/go/openai/v1');
    expect(opencodeBaseUrl({ OPENCODE_PLAN: 'go' }, 'paygo')).toBe('https://opencode.ai/inference/openai/v1');
    expect(opencodeBaseUrl({ OPENCODE_BASE_URL: 'http://127.0.0.1:9/opencode/openai/v1/' })).toBe('http://127.0.0.1:9/opencode/openai/v1');
  });

  it('reviews through the OpenAI-compatible path with the OpenCode key', async () => {
    const { providerFromEnv } = await import('./config-schema.ts');
    // Zen and Go each have their own key and model.
    const both = { OPENCODE_API_KEY: 'zen-key', OPENCODE_MODEL: 'glm-5.3', OPENCODE_GO_API_KEY: 'go-key', OPENCODE_GO_MODEL: 'kimi-k3' };
    expect(providerFromEnv('opencode', both)).toMatchObject({ model: 'glm-5.3', baseUrl: 'https://opencode.ai/inference/openai/v1', apiKey: 'zen-key' });
    const provider = providerFromEnv('opencode', { ...both, OPENCODE_PLAN: 'go' });
    expect(provider).toMatchObject({ kind: 'openai-compatible', model: 'kimi-k3', baseUrl: 'https://opencode.ai/inference/go/openai/v1', apiKey: 'go-key', headers: { 'user-agent': 'open-greptile' } });
    expect(providerFromEnv('opencode', { OPENCODE_API_KEY: 'zen-key', OPENCODE_MODEL: 'glm-5.3', OPENCODE_PLAN: 'go' })).toBeUndefined();
    expect((provider as { headers: Record<string, string> }).headers['x-opencode-session']).toMatch(/^[0-9a-f-]{36}$/);
    expect(providerFromEnv('opencode', { OPENCODE_MODEL: 'kimi-k3' })).toBeUndefined();
  });

  it('asks the doctor for the key and model of the chosen plan', async () => {
    const { requiredProviderEnv } = await import('./config-schema.ts');
    expect(requiredProviderEnv('opencode')).toEqual(['OPENCODE_API_KEY', 'OPENCODE_MODEL']);
    expect(requiredProviderEnv('opencode', { OPENCODE_PLAN: 'go' })).toEqual(['OPENCODE_GO_API_KEY', 'OPENCODE_GO_MODEL']);
  });

  it('moves a Go key saved before Zen and Go had separate keys into the Go slot', async () => {
    const legacy = await startLiveWorker({ settings: { MODEL_PROVIDER: 'opencode', OPENCODE_PLAN: 'go', OPENCODE_API_KEY: 'oc-legacy-go-key-0123', OPENCODE_MODEL: 'kimi-k3' } });
    try {
      const model = JSON.parse((await legacy.call('/api/setup')).body).model;
      expect(model).toMatchObject({ opencodeGoKey: { set: true, source: 'setup' }, opencodeGoModel: { value: 'kimi-k3' }, opencodeKey: { set: false }, opencodeModel: { value: null } });
      expect(legacy.output()).toContain('Moved the saved OpenCode Go key into its own Go setting.');
    } finally {
      await legacy.stop();
    }
  }, 30_000);

  describe('on the Setup page, against a stand-in OpenCode', () => {
    let mock: SetupMock;
    let worker: LiveWorker;
    beforeAll(async () => {
      mock = await startSetupMock();
      worker = await startLiveWorker({ env: { OPENCODE_BASE_URL: `${mock.origin}/opencode/openai/v1` } });
    }, 30_000);
    afterAll(async () => {
      await worker?.stop();
      await mock?.close();
    });

    it('keeps a separate key and model for Go', async () => {
      const go = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'opencode', plan: 'go', apiKey: 'oc-go-key-0123456789', model: 'kimi-k3' } });
      expect(go.status).toBe(200);
      expect(go.body).not.toContain('oc-go-key-0123456789');
      expect(JSON.parse(go.body).model).toMatchObject({ opencodePlan: { value: 'go' }, opencodeGoKey: { set: true }, opencodeGoModel: { value: 'kimi-k3' }, opencodeKey: { set: false } });
      const zenWithoutKey = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'opencode', plan: 'paygo', model: 'glm-5.3' } });
      expect(zenWithoutKey.status).toBe(400);
      expect(JSON.parse(zenWithoutKey.body).message).toContain('Paste your OpenCode Zen API key');
    });

    it('needs a key, keeps it write-only, lists paid chat models and passes Test', async () => {
      const missing = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'opencode', plan: 'paygo', model: 'kimi-k3' } });
      expect(missing.status).toBe(400);
      expect(JSON.parse(missing.body).message).toContain('OpenCode Console');
      const saved = await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'opencode', apiKey: opencodeTestKey, model: 'deepseek-v4.1-flash', plan: 'paygo' } });
      expect(saved.status).toBe(200);
      expect(saved.body).not.toContain(opencodeTestKey);
      expect(JSON.parse(saved.body).model).toMatchObject({
        provider: { value: 'opencode' }, opencodeKey: { set: true, source: 'setup' }, opencodeModel: { value: 'deepseek-v4.1-flash' }, opencodePlan: { value: 'paygo' },
        opencodeBaseUrls: { paygo: `${mock.origin}/opencode/openai/v1` },
      });
      const list = await worker.call('/api/setup/models', { json: { provider: 'opencode', plan: 'paygo' } });
      expect(list.status).toBe(200);
      expect(list.body).not.toContain(opencodeTestKey);
      expect(JSON.parse(list.body).models.map((model: { id: string }) => model.id)).toEqual(['claude-sonnet-5-5', 'deepseek-v4.1-flash', 'glm-5.3', 'gpt-5.5', 'kimi-k3']);
      expect(mock.compatRequests.at(-1)).toMatchObject({ path: '/opencode/openai/v1/models', authorization: `Bearer ${opencodeTestKey}` });
      const test = JSON.parse((await worker.call('/api/setup/model/test', { json: {} })).body);
      expect(test.result).toMatchObject({ ok: true, name: 'model provider' });
      expect(mock.compatRequests.at(-1)).toMatchObject({ path: '/opencode/openai/v1/chat/completions', authorization: `Bearer ${opencodeTestKey}`, userAgent: 'open-greptile' });
      expect(mock.compatRequests.at(-1)?.session).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('names a rejected key in plain language', async () => {
      expect((await worker.call('/api/setup/model', { method: 'PUT', json: { provider: 'opencode', plan: 'paygo', apiKey: 'oc-wrong-key-0123456789', model: 'kimi-k3' } })).status).toBe(200);
      const test = JSON.parse((await worker.call('/api/setup/model/test', { json: {} })).body);
      expect(test.result.ok).toBe(false);
      expect(test.result.detail).toContain('HTTP 401');
      expect(JSON.stringify(test)).not.toContain('oc-wrong-key-0123456789');
    });
  });
});
