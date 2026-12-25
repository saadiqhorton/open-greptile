// The provider contract: a response that does not satisfy the review schema is
// re-asked once, with the validation errors and the field that failed, and a
// failure that survives the repair names the provider and the field.
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { modelReview, repairInput } from './providers.ts';
import { ReviewEngineError, type Provider } from './types.ts';

const servers: Server[] = [];
const requests: Array<Record<string, unknown>> = [];

afterEach(async () => {
  requests.splice(0);
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
});

const validReview = { summary: 'ok', findings: [], reviewReadiness: 5, diagram: null, draftTests: null };

/** A fake Ollama that answers with each scripted content in turn. */
async function ollama(...contents: unknown[]) {
  let index = 0;
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
    const content = contents[Math.min(index++, contents.length - 1)];
    outgoing.setHeader('content-type', 'application/json');
    outgoing.end(JSON.stringify({ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bad address');
  const provider: Provider = { kind: 'ollama', model: 'fixture', baseUrl: 'http://127.0.0.1:' + address.port };
  return provider;
}

const missingSeverity = {
  summary: 'ok',
  findings: [{ path: 'src/a.ts', line: 1, side: 'RIGHT', title: 't', body: 'b', evidence: 'x', category: 'logic', nitpick: false, suggestion: null, suggestionIsReplacement: null }],
  diagram: null,
  draftTests: null,
};

describe('a model response that does not satisfy the schema', () => {
  it('is re-asked once with the validation errors, and the repaired answer is used', async () => {
    const provider = await ollama(missingSeverity, validReview);
    const response = await modelReview(provider, '{"patches":[]}');
    expect(response).toEqual(validReview);
    expect(requests).toHaveLength(2);

    // The repair request keeps the review data as data and says exactly what failed.
    const repair = String((requests[1].messages as Array<{ content: string }>).at(-1)?.content);
    expect(repair).toContain('{"patches":[]}');
    expect(repair).toContain('Your previous answer was rejected by schema validation');
    expect(repair).toContain('findings.0.severity');
    expect(repair).toContain('Return the complete corrected object again');
    // The schema is sent again, so the retry is a real structured request.
    expect(requests[1].format).toBeTruthy();
  });

  it('fails with the field and the provider after one repair attempt', async () => {
    const provider = await ollama(missingSeverity, missingSeverity);
    const failure = await modelReview(provider, '{"patches":[]}').catch((error: unknown) => error);
    expect(requests).toHaveLength(2);
    expect(failure).toBeInstanceOf(ReviewEngineError);
    expect(failure).toMatchObject({ code: 'provider_response' });
    expect((failure as ReviewEngineError).detail).toContain('findings.0.severity');
    expect((failure as ReviewEngineError).detail).toContain('after one repair attempt');
  });

  it('repairs a response that is not JSON at all', async () => {
    const provider = await ollama('I could not review this patch.', validReview);
    await expect(modelReview(provider, '{"patches":[]}')).resolves.toEqual(validReview);
    expect(requests).toHaveLength(2);
    expect(String((requests[1].messages as Array<{ content: string }>).at(-1)?.content)).toContain('did not return JSON');
  });

  it('accepts a JSON answer wrapped in a Markdown fence without a second call', async () => {
    const provider = await ollama('```json\n' + JSON.stringify(validReview) + '\n```');
    await expect(modelReview(provider, '{"patches":[]}')).resolves.toEqual(validReview);
    expect(requests).toHaveLength(1);
  });

  it('skips the repair when a caller asks it to (the doctor can be strict)', async () => {
    const provider = await ollama(missingSeverity, validReview);
    await expect(modelReview(provider, '{"patches":[]}', undefined, { repair: false }))
      .rejects.toMatchObject({ code: 'provider_response', detail: expect.stringContaining('findings.0.severity') });
    expect(requests).toHaveLength(1);
  });
});

describe('a provider that refuses the request', () => {
  it('redacts credentials from the full error body before truncating the log detail', async () => {
    const secret = 'openai-secret-that-must-not-leak-0123456789';
    const oldKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = secret;
    const server = createServer((incoming, outgoing) => {
      incoming.resume();
      outgoing.statusCode = 401;
      outgoing.end('x'.repeat(290) + secret + ' trailing provider response');
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bad address');
    const provider: Provider = { kind: 'ollama', model: 'fixture', baseUrl: 'http://127.0.0.1:' + address.port };

    try {
      const failure = await modelReview(provider, '{"patches":[]}').catch((error: unknown) => error);
      const detail = (failure as ReviewEngineError).detail ?? '';
      expect(detail).not.toContain(secret);
      expect(detail).toContain('[redacted ');
      expect(detail.length).toBeLessThan(400);
    } finally {
      if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldKey;
    }
  });

  it('names the status and the provider message, and is not retried', async () => {
    const server = createServer((incoming, outgoing) => {
      incoming.resume();
      requests.push({ refused: true });
      outgoing.statusCode = 401;
      outgoing.setHeader('content-type', 'application/json');
      outgoing.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bad address');
    const provider: Provider = { kind: 'ollama', model: 'fixture', baseUrl: 'http://127.0.0.1:' + address.port };

    const failure = await modelReview(provider, '{"patches":[]}').catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'provider_credentials' });
    expect((failure as ReviewEngineError).detail).toContain('HTTP 401');
    expect((failure as ReviewEngineError).detail).toContain('Incorrect API key provided');
    // One attempt: a refused request is not a schema problem to repair.
    expect(requests).toHaveLength(1);
  });

  it('explains an unreachable provider instead of the word "unavailable"', async () => {
    const provider: Provider = { kind: 'ollama', model: 'm', baseUrl: 'http://127.0.0.1:1' };
    const failure = await modelReview(provider, '{"patches":[]}').catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'provider_unavailable' });
    expect((failure as ReviewEngineError).detail).toContain('request failed');
    expect((failure as ReviewEngineError).detail).not.toContain('480 s');
    expect((failure as ReviewEngineError).detail).toContain('http://127.0.0.1:1');
  });
});

describe('empty OpenAI-compatible completions', () => {
  it('retries an empty completed message through the coordinator and records only its safe shape', async () => {
    const server = createServer((_incoming, outgoing) => {
      outgoing.setHeader('content-type', 'application/json');
      outgoing.end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', reasoning_content: 'private reasoning omitted' } }],
      }));
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bad address');
    const provider: Provider = { kind: 'openai-compatible', model: 'fixture', baseUrl: 'http://127.0.0.1:' + address.port };

    const failure = await modelReview(provider, '{}', undefined, { repair: false }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'provider_unavailable' });
    expect((failure as ReviewEngineError).detail).toContain('finish_reason=stop');
    expect((failure as ReviewEngineError).detail).toContain('response_fields=choices');
    expect((failure as ReviewEngineError).detail).toContain('choice_fields=finish_reason,message');
    expect((failure as ReviewEngineError).detail).toContain('message_fields=role,reasoning_content');
    expect((failure as ReviewEngineError).detail).not.toContain('private reasoning omitted');
  });

  it('retries a successful envelope missing the message object with safe shape details', async () => {
    const server = createServer((_incoming, outgoing) => {
      outgoing.setHeader('content-type', 'application/json');
      outgoing.end(JSON.stringify({ choices: [{ finish_reason: 'stop' }] }));
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bad address');
    const provider: Provider = { kind: 'openai-compatible', model: 'fixture', baseUrl: 'http://127.0.0.1:' + address.port };

    const failure = await modelReview(provider, '{}', undefined, { repair: false }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'provider_unavailable' });
    expect((failure as ReviewEngineError).detail).toContain('response_fields=choices');
    expect((failure as ReviewEngineError).detail).toContain('choice_fields=finish_reason');
  });

  it('classifies an empty successful stream as retryable and records the delta shape', async () => {
    const server = createServer((_incoming, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
      outgoing.end(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'private reasoning omitted' } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
        'data: [DONE]\n\n',
      );
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bad address');
    const provider: Provider = { kind: 'openai-compatible', model: 'fixture', baseUrl: 'http://127.0.0.1:' + address.port };

    const failure = await modelReview(provider, '{}', undefined, { repair: false, onModelText: () => {} }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'provider_unavailable' });
    expect((failure as ReviewEngineError).detail).toContain('finish_reason=stop');
    expect((failure as ReviewEngineError).detail).toContain('delta_fields=');
    expect((failure as ReviewEngineError).detail).not.toContain('private reasoning omitted');
  });

  it('keeps an explicit model refusal non-retryable', async () => {
    const server = createServer((_incoming, outgoing) => {
      outgoing.setHeader('content-type', 'application/json');
      outgoing.end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: null, refusal: 'private refusal text' } }],
      }));
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bad address');
    const provider: Provider = { kind: 'openai-compatible', model: 'fixture', baseUrl: 'http://127.0.0.1:' + address.port };

    const failure = await modelReview(provider, '{}', undefined, { repair: false }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'provider_response' });
    expect((failure as ReviewEngineError).detail).not.toContain('private refusal text');
  });
});

describe('malformed successful provider envelopes', () => {
  const cases: Array<[string, string]> = [
    ['HTML', '<html>upstream error</html>'],
    ['empty object', '{}'],
    ['null', 'null'],
  ];
  const providers: Array<{ kind: 'ollama' | 'openai' | 'anthropic'; model: string; apiKey?: string; envelope: (raw: string) => unknown }> = [
    { kind: 'ollama', model: 'm', envelope: (raw) => ({ message: { content: raw } }) },
    { kind: 'openai', model: 'm', apiKey: 'k', envelope: (raw) => ({ output: [{ content: [{ type: 'output_text', text: raw }] }] }) },
    { kind: 'anthropic', model: 'm', apiKey: 'k', envelope: (raw) => ({ content: [{ type: 'text', text: raw }] }) },
  ];

  for (const providerBase of providers) {
    for (const [label, raw] of cases) {
      it(`${providerBase.kind} classifies ${label} as a non-retryable provider response`, async () => {
        const server = createServer((_incoming, outgoing) => {
          outgoing.setHeader('content-type', 'application/json');
          outgoing.end(JSON.stringify(providerBase.envelope(raw)));
        });
        servers.push(server);
        await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('bad address');
        const provider = { ...providerBase, baseUrl: 'http://127.0.0.1:' + address.port } as Provider;
        await expect(modelReview(provider, '{}', undefined, { repair: false })).rejects.toMatchObject({ code: 'provider_response' });
      });
    }
    it(`${providerBase.kind} rejects malformed nested envelope values`, async () => {
      const malformed = providerBase.kind === 'ollama' ? { message: [] }
        : providerBase.kind === 'anthropic' ? { content: [null] }
          : { output: [{ content: [null] }] };
      const server = createServer((_incoming, outgoing) => { outgoing.end(JSON.stringify(malformed)); });
      servers.push(server);
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('bad address');
      await expect(modelReview({ ...providerBase, baseUrl: 'http://127.0.0.1:' + address.port } as Provider, '{}', undefined, { repair: false }))
        .rejects.toMatchObject({ code: 'provider_response' });
    });
  }
});

describe('the repair prompt', () => {
  it('truncates a large previous answer and keeps the data separate', () => {
    const prompt = repairInput('{"patches":[]}', 'x'.repeat(10_000), 'findings.0.severity: Invalid option');
    expect(prompt).toContain('{"patches":[]}');
    expect(prompt).toContain('findings.0.severity: Invalid option');
    expect(prompt.length).toBeLessThan(10_000);
    expect(prompt).toContain('…');
  });
});

describe('streaming model text', () => {
  async function httpProvider(
    base: Omit<Extract<Provider, { kind: 'ollama' | 'openai' | 'anthropic' | 'openai-compatible' }>, 'baseUrl'>,
    handler: (request: Record<string, unknown>, index: number, outgoing: import('node:http').ServerResponse) => void,
  ) {
    const seenRequests: Array<Record<string, unknown>> = [];
    const server = createServer(async (incoming, outgoing) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      seenRequests.push(body);
      handler(body, seenRequests.length - 1, outgoing);
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bad address');
    return {
      provider: { ...base, baseUrl: 'http://127.0.0.1:' + address.port } as Provider,
      requests: seenRequests,
    };
  }

  it('streams openai-compatible Chat Completions SSE deltas', async () => {
    const raw = JSON.stringify(validReview);
    const { provider, requests } = await httpProvider({ kind: 'openai-compatible', model: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const part of [raw.slice(0, 7), raw.slice(7, 23), raw.slice(23)]) {
        outgoing.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
      }
      outgoing.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
    const chunks: string[] = [];
    const result = await modelReview(provider, '{"patches":[]}', undefined, { onModelText: (text) => chunks.push(text) });
    expect(result).toEqual(validReview);
    expect(requests[0].stream).toBe(true);
    expect(chunks.join('')).toBe(raw);
  });

  it('shows openai-compatible reasoning deltas while waiting for the final JSON', async () => {
    const raw = JSON.stringify(validReview);
    const { provider } = await httpProvider({ kind: 'openai-compatible', model: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const thought of ['Inspecting ', 'the changed return type.']) {
        outgoing.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: thought } }] })}\n\n`);
      }
      for (const part of [raw.slice(0, 15), raw.slice(15)]) {
        outgoing.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
      }
      outgoing.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
    const chunks: Array<{ text: string; channel?: string }> = [];
    const result = await modelReview(provider, '{"patches":[]}', undefined, {
      onModelText: (text, _reset, channel) => chunks.push({ text, channel }),
    });
    expect(result).toEqual(validReview);
    expect(chunks.filter((chunk) => chunk.channel === 'reasoning').map((chunk) => chunk.text).join('')).toBe('Inspecting the changed return type.');
    expect(chunks.filter((chunk) => chunk.channel === 'content').map((chunk) => chunk.text).join('')).toBe(raw);
  });

  it('keeps reasoning and final content separate for ollama, openai and anthropic streams', async () => {
    const raw = JSON.stringify(validReview);
    const collect = async (provider: Provider) => {
      const events: Array<{ text: string; channel?: string }> = [];
      const result = await modelReview(provider, '{"patches":[]}', undefined, {
        onModelText: (text, _reset, channel) => events.push({ text, channel }),
      });
      expect(result).toEqual(validReview);
      return {
        reasoning: events.filter((event) => event.channel === 'reasoning').map((event) => event.text).join(''),
        content: events.filter((event) => event.channel === 'content').map((event) => event.text).join(''),
      };
    };

    const ollama = await httpProvider({ kind: 'ollama', model: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'application/x-ndjson' });
      outgoing.write(JSON.stringify({ message: { thinking: 'Ol ', content: '' }, done: false }) + '\n');
      outgoing.write(JSON.stringify({ message: { thinking: 'thought. ', content: '' }, done: false }) + '\n');
      outgoing.end(JSON.stringify({ message: { content: raw }, done: true }) + '\n');
    });
    expect(await collect(ollama.provider)).toEqual({ reasoning: 'Ol thought. ', content: raw });

    const openai = await httpProvider({ kind: 'openai', model: 'fixture', apiKey: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
      outgoing.write(`data: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'Checked ' })}\n\n`);
      outgoing.write(`data: ${JSON.stringify({ type: 'response.reasoning_text.delta', delta: 'the diff.' })}\n\n`);
      outgoing.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: raw })}\n\n`);
      outgoing.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`);
    });
    expect(await collect(openai.provider)).toEqual({ reasoning: 'Checked the diff.', content: raw });

    const anthropic = await httpProvider({ kind: 'anthropic', model: 'fixture', apiKey: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
      outgoing.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Read ' } })}\n\n`);
      outgoing.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'the patch.' } })}\n\n`);
      outgoing.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: raw } })}\n\n`);
      outgoing.end(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`);
    });
    expect(await collect(anthropic.provider)).toEqual({ reasoning: 'Read the patch.', content: raw });
  });

  it('streams ollama NDJSON deltas and preserves the done:false truncation error', async () => {
    const raw = JSON.stringify(validReview);
    const { provider, requests } = await httpProvider({ kind: 'ollama', model: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'application/x-ndjson' });
      outgoing.write(JSON.stringify({ message: { content: raw.slice(0, 12) }, done: false }) + '\n');
      outgoing.write(JSON.stringify({ message: { content: raw.slice(12) }, done: false }) + '\n');
      outgoing.end(JSON.stringify({ message: { content: '' }, done: true }) + '\n');
    });
    const chunks: string[] = [];
    const result = await modelReview(provider, '{"patches":[]}', undefined, { onModelText: (text) => chunks.push(text) });
    expect(result).toEqual(validReview);
    expect(requests[0].stream).toBe(true);
    expect(chunks.join('')).toBe(raw);

    const truncated = await httpProvider({ kind: 'ollama', model: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'application/x-ndjson' });
      outgoing.end(JSON.stringify({ message: { content: raw }, done: false }) + '\n');
    });
    await expect(modelReview(truncated.provider, '{"patches":[]}', undefined, { onModelText: () => {} }))
      .rejects.toMatchObject({ code: 'provider_response', detail: expect.stringContaining('done: false') });
  });

  it('streams OpenAI Responses SSE text deltas', async () => {
    const raw = JSON.stringify(validReview);
    const { provider, requests } = await httpProvider({ kind: 'openai', model: 'fixture', apiKey: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const part of [raw.slice(0, 9), raw.slice(9)]) {
        outgoing.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: part })}\n\n`);
      }
      outgoing.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`);
    });
    const chunks: string[] = [];
    const result = await modelReview(provider, '{"patches":[]}', undefined, { onModelText: (text) => chunks.push(text) });
    expect(result).toEqual(validReview);
    expect(requests[0].stream).toBe(true);
    expect(chunks.join('')).toBe(raw);
  });

  it('streams Anthropic Messages SSE deltas and keeps stop_reason handling', async () => {
    const raw = JSON.stringify(validReview);
    const { provider, requests } = await httpProvider({ kind: 'anthropic', model: 'fixture', apiKey: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
      outgoing.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { stop_reason: null } })}\n\n`);
      for (const part of [raw.slice(0, 10), raw.slice(10)]) {
        outgoing.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: part } })}\n\n`);
      }
      outgoing.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`);
      outgoing.end(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    });
    const chunks: string[] = [];
    const result = await modelReview(provider, '{"patches":[]}', undefined, { onModelText: (text) => chunks.push(text) });
    expect(result).toEqual(validReview);
    expect(requests[0].stream).toBe(true);
    expect(chunks.join('')).toBe(raw);

    const stopped = await httpProvider({ kind: 'anthropic', model: 'fixture', apiKey: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
      outgoing.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: raw } })}\n\n`);
      outgoing.end(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } })}\n\n`);
    });
    await expect(modelReview(stopped.provider, '{"patches":[]}', undefined, { onModelText: () => {} }))
      .rejects.toMatchObject({ code: 'provider_response', detail: expect.stringContaining('stop_reason max_tokens') });
  });

  it('resets live text before a repair attempt and validates the repaired stream', async () => {
    const invalid = JSON.stringify(missingSeverity);
    const valid = JSON.stringify(validReview);
    const { provider } = await httpProvider({ kind: 'ollama', model: 'fixture' }, (_body, index, outgoing) => {
      const payload = index === 0 ? invalid : valid;
      outgoing.writeHead(200, { 'content-type': 'application/x-ndjson' });
      outgoing.write(JSON.stringify({ message: { content: payload.slice(0, 8) }, done: false }) + '\n');
      outgoing.end(JSON.stringify({ message: { content: payload.slice(8) }, done: true }) + '\n');
    });
    const events: Array<{ text: string; reset: boolean; channel?: string }> = [];
    const result = await modelReview(provider, '{"patches":[]}', undefined, {
      onModelText: (text, reset, channel) => events.push({ text, reset: reset === true, channel }),
    });
    expect(result).toEqual(validReview);
    const resetAt = events.findIndex((event) => event.reset);
    expect(resetAt).toBeGreaterThan(0);
    expect(events.slice(0, resetAt).map((event) => event.text).join('')).toBe(invalid);
    expect(events.slice(0, resetAt).every((event) => event.channel === 'content')).toBe(true);
    expect(events[resetAt].text).toBe('');
    expect(events.slice(resetAt + 1).map((event) => event.text).join('')).toBe(valid);
  });

  it('keeps non-stream requests non-streaming when no callback is supplied', async () => {
    const { provider, requests } = await httpProvider({ kind: 'ollama', model: 'fixture' }, (_body, _index, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ message: { content: JSON.stringify(validReview) }, done: true }));
    });
    await expect(modelReview(provider, '{"patches":[]}')).resolves.toEqual(validReview);
    expect(requests[0].stream).toBe(false);
  });
});
