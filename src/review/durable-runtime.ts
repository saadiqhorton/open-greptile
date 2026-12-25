import { mkdir, chmod } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { stream, streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry, GenerationTask, Harness, ToolResultEntry, UserEntry, createRegistry, defineExtension, defineTool, hook,
} from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Provider } from "./types.ts";

export type DurableReviewLimits = { calls: number; elapsedMs: number; tokens: number; toolBytes: number };
export type DurableReviewTool = {
  name: string;
  description: string;
  parameters: object;
  execute(input: unknown, signal?: AbortSignal): Promise<unknown>;
};
export type DurableToolResult = { name: string; arguments: unknown; result: unknown; error?: boolean };
export type DurableReviewResult = {
  text: string;
  toolResults: DurableToolResult[];
  usage: { input: number; output: number; total: number };
  metrics: { calls: number; elapsedMs: number; tokens: number; toolBytes: number };
  incomplete: boolean;
  exhausted?: "calls" | "elapsedMs" | "tokens" | "toolBytes" | "interrupted" | "model";
};
export type DurableReviewOptions = {
  directory: string;
  provider: Extract<Provider, { kind: "openai-compatible" }>;
  instructions: string;
  prompt: string;
  tools: readonly DurableReviewTool[];
  limits: DurableReviewLimits;
  signal?: AbortSignal;
  onText?: (text: string, reset?: boolean) => void;
  onToolResult?: (result: DurableToolResult) => void;
};

type PersistedToolRecord = { name: string; arguments: unknown; result: unknown; error?: boolean };
const dataFile = "session.sqlite";
const lockFile = "session.lock.sqlite";
const safeJson = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? Number(item) : item);
const utf8Bytes = (value: unknown) => Buffer.byteLength(safeJson(value) ?? "null");
/** The continuation a resumed session sends, so the committed transcript carries the question once. */
const continuationPrompt = "Continue the review from where it stopped and return the JSON answer.";

/** Hold an OS-released SQLite exclusive lock for a session's maintenance or write lifetime. */
export async function withDurableSessionLock<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const folder = resolve(directory);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  const path = join(folder, lockFile);
  const lock = new DatabaseSync(path, { timeout: 0 });
  await chmod(path, 0o600).catch(() => undefined);
  try {
    lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    throw new Error("Durable review session is already open", { cause: error });
  }
  try {
    return await work();
  } finally {
    try { lock.exec("ROLLBACK"); } catch { /* A connection close also releases the OS lock. */ }
    lock.close();
  }
}

async function openRunBudget(directory: string, limits: DurableReviewLimits) {
  const path = join(directory, "session.budget.sqlite");
  const db = new DatabaseSync(path, { timeout: 0 });
  db.exec("CREATE TABLE IF NOT EXISTS run_budget (id INTEGER PRIMARY KEY CHECK (id = 1), deadline_ms INTEGER NOT NULL, limits TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS model_calls (call_key TEXT PRIMARY KEY, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, actual_tokens INTEGER)");
  const encoded = safeJson(limits) ?? "{}";
  const current = db.prepare("SELECT deadline_ms, limits FROM run_budget WHERE id = 1").get() as { deadline_ms: number; limits: string } | undefined;
  if (current) {
    if (current.limits !== encoded) {
      db.close();
      throw new Error("Durable review budget changed for an existing session");
    }
    await chmod(path, 0o600).catch(() => undefined);
    return new DurableBudgetLedger(db, current.deadline_ms, current.deadline_ms - limits.elapsedMs);
  }
  const started = Date.now();
  const deadline = started + limits.elapsedMs;
  db.prepare("INSERT INTO run_budget (id, deadline_ms, limits) VALUES (1, ?, ?)").run(deadline, encoded);
  await chmod(path, 0o600).catch(() => undefined);
  return new DurableBudgetLedger(db, deadline, started);
}

class DurableBudgetLedger {
  readonly db: DatabaseSync;
  readonly deadline: number;
  readonly started: number;
  constructor(db: DatabaseSync, deadline: number, started: number) {
    this.db = db;
    this.deadline = deadline;
    this.started = started;
  }
  get calls() { return Number((this.db.prepare("SELECT COUNT(*) AS count FROM model_calls").get() as { count: number }).count); }
  get tokens() { return Number((this.db.prepare("SELECT COALESCE(SUM(COALESCE(actual_tokens, input_tokens + output_tokens)), 0) AS total FROM model_calls").get() as { total: number }).total); }
  /**
   * The output-token ceiling for one request, clamped to what the token budget has left *before* any exhaustion
   * decision, so even a request that reaches the provider cannot answer past it. `exhausted` reports the budget that
   * leaves no room for the request at all. A request already reserved under `key` (a resumed attempt) keeps its
   * ceiling and is not charged again.
   */
  budget(key: string, inputTokens: number, callLimit: number, tokenLimit: number, modelMaxOutput: number): { output: number; exhausted?: "calls" | "tokens" } {
    const existing = this.db.prepare("SELECT output_tokens FROM model_calls WHERE call_key = ?").get(key) as { output_tokens: number } | undefined;
    if (existing) return { output: existing.output_tokens };
    const remaining = tokenLimit - this.tokens - inputTokens;
    const output = Math.max(1, Math.min(modelMaxOutput, Math.floor(remaining / 2) || remaining));
    if (this.calls >= callLimit) return { output, exhausted: "calls" };
    if (remaining < 1) return { output, exhausted: "tokens" };
    this.db.prepare("INSERT INTO model_calls (call_key, input_tokens, output_tokens) VALUES (?, ?, ?)").run(key, inputTokens, output);
    return { output };
  }
  settle(key: string, actualTokens: number) {
    if (Number.isFinite(actualTokens) && actualTokens > 0) this.db.prepare("UPDATE model_calls SET actual_tokens = ? WHERE call_key = ?").run(actualTokens, key);
  }
  close() { this.db.close(); }
}

function makeModels(provider: DurableReviewOptions["provider"], directory: string, maxTokens: number) {
  const modelId = provider.model;
  const baseUrl = provider.baseUrl.replace(/\/$/, "");
  const headers = { ...provider.headers, "x-opencode-session": stableSessionId(directory) };
  const model = {
    id: modelId,
    name: modelId,
    api: "openai-completions" as const,
    provider: "opengreptile-review",
    baseUrl,
    headers,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: Math.max(maxTokens * 4, 32768),
    maxTokens: Math.max(1, Math.min(maxTokens, 4096)),
  };
  const configured = createProvider({
    id: model.provider,
    name: "OpenGreptile review provider",
    baseUrl,
    headers,
    auth: {
      apiKey: {
        name: "Review provider API key",
        resolve: async () => ({ auth: { apiKey: provider.apiKey ?? "local" } }),
      },
    },
    models: [model],
    api: { "openai-completions": { stream, streamSimple } },
  });
  const models = createModels();
  models.setProvider(configured);
  return { models, model };
}

function stableSessionId(directory: string) {
  const hex = createHash("sha256").update(resolve(directory)).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The request ID this run submits under. The session's stable ID dedupes a crash-resumed input while it is still
 * queued or placed — the SIGKILL path — and reuses a finished answer instead of starting another run. Any settled
 * submission without an answer (`aborted`, `interrupted`, `model_error`, `turn_limit`, `restart_limit`) has nothing to
 * wait for: the next run submits under its own resume ID, so a retry dispatches instead of finding a dead submission.
 * Reopening that resume dedupes to its answer in turn.
 */
async function requestIdFor(harness: Harness, conversationId: ConversationId, base: string): Promise<string> {
  return harness.commit(async (tx) => {
    let candidate = base;
    for (let ordinal = 1; ordinal <= 32; ordinal++) {
      const stored = await tx.submissionByRequest(conversationId, candidate);
      if (stored === undefined || stored.status !== "unanswered") return candidate;
      candidate = `${base}:resume:${ordinal}`;
    }
    return `${base}:resume:${Date.now()}`;
  }, BACKGROUND_CONTEXT);
}

function decodeToolResult(entry: { model?: readonly unknown[] }): PersistedToolRecord | undefined {
  const msg = entry.model?.[0] as { content?: unknown } | undefined;
  if (!Array.isArray(msg?.content)) return undefined;
  const text = msg.content.map((part) => (part as { text?: string }).text ?? "").join("");
  try {
    const record = JSON.parse(text) as PersistedToolRecord;
    return typeof record?.name === "string" && "arguments" in record ? record : undefined;
  } catch { return undefined; }
}

function usageTotals(usage: { models: Record<string, unknown> }) {
  let input = 0;
  let output = 0;
  for (const raw of Object.values(usage.models)) {
    const value = raw as { input?: number; output?: number; totalTokens?: number };
    input += value.input ?? 0;
    output += value.output ?? 0;
  }
  return { input, output, total: input + output };
}

export async function runDurableInvestigation(options: DurableReviewOptions): Promise<DurableReviewResult> {
  let started = Date.now();
  let deadline = started + options.limits.elapsedMs;
  const folder = resolve(options.directory);
  if (!Number.isInteger(options.limits.calls) || options.limits.calls < 1 || options.limits.elapsedMs < 1 || options.limits.tokens < 1 || options.limits.toolBytes < 1)
    throw new RangeError("Durable review limits must be positive");
  if (!options.prompt.trim() || !options.instructions.trim()) throw new TypeError("Durable review prompt and instructions are required");
  if (options.signal?.aborted) return emptyResult("interrupted");

  return withDurableSessionLock(folder, async () => {
    const ledger = await openRunBudget(folder, options.limits);
    try {
      ({ started, deadline } = ledger);
      if (Date.now() >= deadline) return emptyResult("elapsedMs");
      const dbPath = join(folder, dataFile);
      const storage = await openNodeSqliteStorage(dbPath);
      await chmod(dbPath, 0o600).catch(() => undefined);
      const { models, model } = makeModels(options.provider, folder, options.limits.tokens);
      const registry = createRegistry();
      let callsUsed = 0;
      let bytesUsed = 0;
      let exhausted: DurableReviewResult["exhausted"];
      const toolResults: DurableToolResult[] = [];
      let harness: Harness | undefined;
      let currentRequestKey: string | undefined;
      let stopRun = () => {};
      const tools = options.tools.map((descriptor) => defineTool({
        name: descriptor.name,
        description: descriptor.description,
        parameters: descriptor.parameters,
        replay: "unsafe" as const,
        executionMode: "sequential" as const,
        execute: async (input: unknown, _api, context) => {
          const record: PersistedToolRecord = { name: descriptor.name, arguments: input, result: null };
          if (Date.now() - started >= options.limits.elapsedMs) {
            exhausted = "elapsedMs";
            record.error = true;
            record.result = { error: "Review time budget exhausted" };
          } else {
            try { record.result = await descriptor.execute(input, context.abortSignal); }
            catch (error) { record.error = true; record.result = { error: error instanceof Error ? error.message : "Tool failed" }; }
          }
          const size = utf8Bytes(record);
          if (bytesUsed + size > options.limits.toolBytes) {
            exhausted = "toolBytes";
            record.error = true;
            record.result = { error: "Review tool output budget exhausted" };
          }
          bytesUsed += Math.min(size, Math.max(0, options.limits.toolBytes - bytesUsed));
          const text = safeJson(record) ?? "null";
          const result = { output: [{ type: "text" as const, text }], details: null };
          toolResults.push(record);
          return result;
        },
      }));
      registry.install(defineExtension({
        name: "opengreptile-review-tools",
        tools,
        hooks: [hook(GenerationTask, {
          beforeProviderRequest: async ({ model: requestModel, payload }, api) => {
            const active = harness;
            if (active === undefined) return { payload };
            const task = await active.getTask(api.taskId, BACKGROUND_CONTEXT);
            const checkpoint = task?.state as { checkpoint?: { attempt?: number } } | undefined;
            const attempt = checkpoint?.checkpoint?.attempt ?? 1;
            const serialized = safeJson(payload) ?? "null";
            const requestKey = createHash("sha256").update(`${api.taskId}:${attempt}:`).update(serialized).digest("hex");
            // Clamped first, so the body never carries a ceiling the remaining token budget cannot pay for.
            const allowance = ledger.budget(
              requestKey,
              Math.max(1, Math.ceil(Buffer.byteLength(serialized) / 4)),
              options.limits.calls,
              options.limits.tokens,
              requestModel.maxTokens,
            );
            currentRequestKey = requestKey;
            callsUsed = ledger.calls;
            const body = payload as Record<string, unknown>;
            const key = "max_tokens" in body ? "max_tokens" : "max_completion_tokens";
            if (key in body) body[key] = Math.min(Number(body[key]) || requestModel.maxTokens, allowance.output);
            const reason = Date.now() - started >= options.limits.elapsedMs ? "elapsedMs" : allowance.exhausted;
            if (reason === undefined) return { payload };
            exhausted = reason;
            // `hooks.each` reports a hook throw and swallows it unless the request's task is abort-marked, so mark it
            // and wait for that mark before throwing: the throw then cancels this request instead of leaving it to
            // dispatch. The conversation abort is what stops the run; the task abort covers a request outside it. Neither
            // is awaited, since both join this very run.
            stopRun();
            void active.abortTask(api.taskId, BACKGROUND_CONTEXT).catch(() => undefined);
            for (let wait = 0; wait < 100; wait++) {
              const marked = await active.getTask(api.taskId, BACKGROUND_CONTEXT).catch(() => undefined);
              if (marked === undefined || marked.abortRequested) break;
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            throw new Error(reason === "calls"
              ? "Review call budget exhausted"
              : reason === "tokens" ? "Review token budget exhausted" : "Review time budget exhausted");
          },
          afterResponse: (message) => {
            if (currentRequestKey) ledger.settle(currentRequestKey, message.usage.totalTokens);
          },
        })],
      }));
      try {
        harness = await Harness.open(storage, {
          models,
          registry,
          // Resolved at each use: a retry spends a dispatch, so what the call budget has left bounds them.
          settings: () => ({
            // At least one retry stays available: re-entering the hook is how a spent ledger, or a host that stopped
            // mid-request, is turned into a refusal instead of a dispatch. Each further attempt is charged like any
            // request, so what the call budget has left bounds it.
            retry: { enabled: true, maxRetries: Math.max(1, options.limits.calls - ledger.calls), baseDelayMs: 0 },
            restartLimit: 2,
            // Summarization calls the provider outside the hooks, so it would be spent without being counted.
            compaction: { enabled: false },
            progress: { persistWithinMs: 0 },
            stream: { maxRetries: 0 },
          }),
        }, BACKGROUND_CONTEXT);
        const root = await harness.root(BACKGROUND_CONTEXT, {
          // The call budget stops the run one request before this turn limit would, so the budget — not the limit — is
          // what a run that keeps calling tools reports.
          agent: { model: { provider: model.provider, modelId: model.id }, instructions: options.instructions, maxTurns: options.limits.calls + 1 },
        });
        const entriesPage = await root.entries({ order: "ascending" }, 10000, undefined, BACKGROUND_CONTEXT);
        let committedInput = false;
        for (const entry of entriesPage.items) {
          committedInput ||= UserEntry.is(entry);
          if (ToolResultEntry.is(entry)) {
            const record = decodeToolResult(entry);
            if (record) { toolResults.push(record); bytesUsed += utf8Bytes(record); }
          }
        }
        stopRun = () => { void root.abort(BACKGROUND_CONTEXT).catch(() => undefined); };
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(() => { exhausted = "elapsedMs"; stopRun(); }, remaining);
        const abort = () => { stopRun(); };
        options.signal?.addEventListener("abort", abort, { once: true });
        const watch = await root.watch(BACKGROUND_CONTEXT, { min: 1, max: 10000 });
        let lastText = "";
        watch.start(async (call) => {
          if (call.kind !== "value") return;
          const latest = [...call.value.entries].reverse().find((entry) => AssistantEntry.is(entry));
          const message = latest?.model?.[0] as { content?: readonly { type?: string; text?: string }[] } | undefined;
          const next = message?.content?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("") ?? "";
          if (next === lastText) return;
          if (next.startsWith(lastText)) options.onText?.(next.slice(lastText.length));
          else options.onText?.(next, true);
          lastText = next;
        });
        let runWasAnswered = false;
        try {
          const requestId = await requestIdFor(harness, root.id, stableSessionId(folder));
          // The question is in the transcript once it was placed: a resume continues it instead of billing it again.
          const submission = await root.submit(
            { type: "input", content: committedInput ? continuationPrompt : options.prompt, requestId },
            BACKGROUND_CONTEXT,
          );
          const settled = await submission.wait(BACKGROUND_CONTEXT);
          runWasAnswered = settled.status === "done";
          if (!runWasAnswered) {
            const reason = (settled as { reason?: string }).reason;
            exhausted ??= options.signal?.aborted ? "interrupted" : reason === "turn_limit" ? "calls" : "model";
          }
        } finally {
          await watch.stop();
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", abort);
        }
        const finalEntries = await root.entries({ order: "ascending" }, 10000, undefined, BACKGROUND_CONTEXT);
        let text = "";
        for (const entry of finalEntries.items) {
          if (ToolResultEntry.is(entry)) {
            const record = decodeToolResult(entry);
            if (record) toolResults.push(record);
          } else if (AssistantEntry.is(entry)) {
            const message = entry.model?.[0] as { content?: unknown[] } | undefined;
            if (Array.isArray(message?.content)) text = message.content.filter((part) => (part as { type?: string }).type === "text").map((part) => (part as { text?: string }).text ?? "").join("");
          }
        }
        const usage = usageTotals(await harness.usage(BACKGROUND_CONTEXT));
        // A budget can be spent without a request having been refused: the clamp kept every request under the token
        // ceiling, and a request the run never settled is visible only in the ledger. Both budgets are therefore
        // reported from what the run spent, which outranks the generic `model` verdict of a run that simply failed, but
        // never a reason the run already knows better — an interrupted or timed-out run.
        const spent = ledger.calls >= options.limits.calls
          ? "calls"
          : usage.total >= options.limits.tokens || ledger.tokens >= options.limits.tokens ? "tokens" : undefined;
        if (spent !== undefined && (exhausted === undefined || exhausted === "model")) exhausted = spent;
        const uniqueTools = new Map<string, DurableToolResult>();
        for (const result of toolResults) uniqueTools.set(safeJson(result) ?? "", result);
        const returnedTools = [...uniqueTools.values()];
        for (const result of returnedTools) options.onToolResult?.(result);
        return {
          text,
          toolResults: returnedTools,
          usage,
          metrics: { calls: callsUsed, elapsedMs: Date.now() - started, tokens: usage.total, toolBytes: bytesUsed },
          incomplete: exhausted !== undefined || !runWasAnswered,
          ...(exhausted ? { exhausted } : {}),
        };
      } catch (error) {
        exhausted = options.signal?.aborted ? "interrupted" : exhausted ?? "model";
        return { ...emptyResult(exhausted), toolResults, metrics: { calls: callsUsed, elapsedMs: Date.now() - started, tokens: ledger.tokens, toolBytes: bytesUsed } };
      } finally {
        // Every path closes both handles: an open sqlite connection outlives its directory otherwise.
        if (harness) await harness.close(BACKGROUND_CONTEXT);
        else await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
      }
    } finally {
      ledger.close();
    }
  });
}

function emptyResult(exhausted: NonNullable<DurableReviewResult["exhausted"]>): DurableReviewResult {
  return { text: "", toolResults: [], usage: { input: 0, output: 0, total: 0 }, metrics: { calls: 0, elapsedMs: 0, tokens: 0, toolBytes: 0 }, incomplete: true, exhausted };
}
