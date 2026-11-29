import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runSubscriptionAgent } from "./subscription-agents.ts";

const directories: string[] = [];
const envKeys = ["CODEX_BIN", "CLAUDE_BIN", "AGENT_LOG", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
const previous = new Map(envKeys.map((key) => [key, process.env[key]]));

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  for (const key of envKeys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function shim(source: string) {
  const directory = await mkdtemp(join(tmpdir(), "open-greptile-agent-test-"));
  directories.push(directory);
  const executable = join(directory, "agent");
  await writeFile(executable, source, { mode: 0o700 });
  await chmod(executable, 0o700);
  return { directory, executable };
}

it("runs Codex with a read-only sandbox, schema output, and stdin data", async () => {
  const { directory, executable } = await shim(`#!/bin/sh
printf '%s' "$@" > "$AGENT_LOG"
cat > /dev/null
printf '{"summary":"ok","findings":[],"diagram":null,"draftTests":null}'
`);
  const log = join(directory, "args");
  process.env.CODEX_BIN = executable;
  process.env.AGENT_LOG = log;
  process.env.OPENAI_API_KEY = "must-not-inherit";
  const result = await runSubscriptionAgent("codex-agent", "{\"patch\":\"private\"}", "review safely", { type: "object" });
  expect(result).toEqual({ summary: "ok", findings: [], diagram: null, draftTests: null });
  const args = await readFile(log, "utf8");
  expect(args).toContain("--sandboxread-only");
  expect(args).toContain("--output-schema");
  expect(args).toContain("--ephemeral");
});

it("unwraps Claude structured output and removes API-key credentials", async () => {
  const { executable } = await shim(`#!/bin/sh
if [ -n "$ANTHROPIC_API_KEY" ]; then exit 2; fi
cat > /dev/null
printf '{"structured_output":{"answer":"evidence based"}}'
`);
  process.env.CLAUDE_BIN = executable;
  process.env.ANTHROPIC_API_KEY = "must-not-inherit";
  const result = await runSubscriptionAgent("claude-code", "question", "answer safely", { type: "object" });
  expect(result).toEqual({ answer: "evidence based" });
});
