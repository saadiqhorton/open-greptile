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

const validReview = { summary: 'ok', findings: [], diagram: null, draftTests: null };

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
    expect((failure as ReviewEngineError).detail).toContain('did not answer');
    expect((failure as ReviewEngineError).detail).toContain('http://127.0.0.1:1');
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
