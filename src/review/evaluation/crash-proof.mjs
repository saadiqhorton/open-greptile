// Offline proof that a Pi Durable review session survives SIGKILL: a committed tool result is
// reused instead of re-run, and a request in flight is retried within the call budget.
// Run from the repo root: node --experimental-strip-types src/review/evaluation/crash-proof.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const runtime = join(root, 'src', 'review', 'durable-runtime.ts');
const dir = await mkdtemp(join(tmpdir(), 'pi-durable-crash-'));
const childPath = join(dir, 'child.mjs');
await writeFile(childPath, `
import { appendFile } from 'node:fs/promises';
import { runDurableInvestigation } from ${JSON.stringify(runtime)};
const [directory, baseUrl, toolLog, limit] = process.argv.slice(2);
const result = await runDurableInvestigation({
  directory,
  provider: {kind:'openai-compatible',model:'loopback',baseUrl},
  instructions: 'Use read_fixture for the local fixture.',
  prompt: 'Read the fixture and answer done.',
  tools: [{name:'read_fixture',description:'Read the fixture.',parameters:{type:'object',properties:{}},execute:async()=>{
    await appendFile(toolLog,'used\\n'); return {value:'fixture'};
  }}],
  limits:{calls:Number(limit), elapsedMs:20000, tokens:20000, toolBytes:4096},
});
console.log(JSON.stringify(result));
`);

try {
  for (const limit of [2, 5]) {
    const session = join(dir, 'session-' + limit);
    const toolLog = join(dir, 'tools-' + limit);
    const requests = [];
    let requestTwo;
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); requests.push(body);
      // Hold the second request open: it is the one in flight when the host dies.
      if (requests.length === 2) { requestTwo(); return; }
      if (requests.length !== 1 && requests.length !== 3) { res.writeHead(500).end('unexpected dispatch'); return; }
      const tool = requests.length === 1;
      const frame = tool ? { tool_calls: [{ index: 0, id: 'call-fixture', type: 'function', function: { name: 'read_fixture', arguments: '{}' } }] } : { content: 'done' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const data of [
        { choices: [{ index: 0, delta: frame, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] },
        { choices: [], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } },
      ]) res.write('data: ' + JSON.stringify(data) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
    function start() {
      const child = spawn(process.execPath, ['--experimental-strip-types', childPath, session, baseUrl, toolLog, String(limit)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', (x) => stdout += x);
      child.stderr.on('data', (x) => stderr += x);
      return { child, done: once(child, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr })) };
    }
    try {
      let notify;
      const second = new Promise((resolve) => notify = resolve);
      requestTwo = notify;
      const first = start();
      await Promise.race([second, first.done.then((exit) => { throw Error(JSON.stringify(exit)); })]);
      // The tool result reached the transcript before the host died, with no second answer yet.
      assert(requests[1].messages.some(({ role, content }) => role === 'tool' && String(content).includes('fixture')));
      first.child.kill('SIGKILL');
      assert.equal((await first.done).signal, 'SIGKILL');
      const resumed = await start().done;
      assert.equal(resumed.code, 0, resumed.stderr);
      const result = JSON.parse(resumed.stdout);
      console.log(JSON.stringify({ limit, dispatches: requests.length, result }));

      // The committed tool result survived the kill and the tool did not run again.
      assert.equal((await readFile(toolLog, 'utf8')).trim(), 'used');
      assert.equal(result.toolResults.length, 1);

      if (limit === 2) {
        // The request in flight is retried as the next attempt, which reaches the call budget.
        // The resumed run may dispatch again before it stops, so only what the runtime
        // guarantees is asserted: one tool run, the result stays incomplete at the call budget,
        // and no complete review is claimed.
        assert.equal(result.incomplete, true);
        assert.equal(result.exhausted, 'calls');
        assert.equal(result.metrics.calls, limit);
        assert(requests.length <= 3, `unexpected dispatches: ${requests.length}`);
      } else {
        // Retrying the interrupted attempt within budget finishes the review; reopening the
        // finished session afterwards dispatches nothing and still reports the answer.
        assert.equal(requests.length, 3);
        assert.equal(result.text, 'done');
        assert.equal(result.incomplete, false);
        const reopened = await start().done;
        assert.equal(reopened.code, 0, reopened.stderr);
        assert.equal(JSON.parse(reopened.stdout).text, 'done');
        assert.equal(requests.length, 3);
        assert.equal((await readFile(toolLog, 'utf8')).trim(), 'used');
      }
    } finally {
      server.closeAllConnections(); server.close();
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
