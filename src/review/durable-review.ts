import { createHash } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { repositoryKnowledge, rulesFor, sourceAllowed } from "./context.ts";
import { expireDurableReviews } from "./durable-retention.ts";
import { runDurableInvestigation } from "./durable-runtime.ts";
import { collectDurableChanges, evidenceFromTools, inventoryPage, snapshotReviewTools } from "./durable-tools.ts";
import type { BlobEntry, ChangedFile, Repository } from "./git.ts";
import type { ReviewPolicy } from "./policy.ts";
import { reviewInstructions, responseSchema, type ModelResponse } from "./providers.ts";
import { ReviewEngineError, type DurableReviewLimits, type ReviewOptions } from "./types.ts";

const investigationResponse = responseSchema.extend({ reviewedPaths: z.array(z.string()) });
const investigationInstructions = reviewInstructions("use tools other than the supplied read-only snapshot tools") + ` You are one investigator. Read each changed file's changed lines through read_diff, following offsets until the end. Use the inventory to prioritize work and use read_source and search_source for related evidence. Finding citations must come from your tool results. Inventory alone is not evidence. Include a path in reviewedPaths only if you inspected the entire diff for that file. If you run out of time or context, return the work you completed and list only the paths fully reviewed. Put the explanation for each finding in body. Return exactly one JSON object conforming to this schema without Markdown fences: ${JSON.stringify(z.toJSONSchema(investigationResponse))}`;

const limitsSchema = z.strictObject({
  calls: z.number().int().min(1).max(250),
  elapsedMs: z.number().int().min(1).max(600_000),
  tokens: z.number().int().min(1).max(1_000_000),
  toolBytes: z.number().int().min(1).max(1_000_000),
});

const defaultLimits: DurableReviewLimits = {
  calls: 40,
  elapsedMs: 180_000,
  tokens: 160_000,
  toolBytes: 180_000,
};

const incompleteResponse: ModelResponse = {
  summary: "The investigation ended before returning a verified review.",
  findings: [],
  reviewReadiness: 0,
  diagram: null,
  draftTests: null,
};

export async function investigateChanges(input: {
  run: NonNullable<ReviewOptions["durable"]>;
  options: ReviewOptions;
  repository: Repository;
  base: string;
  head: string;
  policyRef: string;
  policy: ReviewPolicy;
  changes: ChangedFile[];
  baseTree: Map<string, BlobEntry>;
  headTree: Map<string, BlobEntry>;
  rulesTree: Map<string, BlobEntry>;
  /** Sensitive-path filter that already honors the CLI --include list. */
  reviewablePath?: (path: string) => boolean;
}) {
  const { run, options, repository, base, head, policyRef, policy, changes, baseTree, headTree, rulesTree, reviewablePath = sourceAllowed } = input;
  if (options.provider.kind !== "openai-compatible") {
    throw new ReviewEngineError("provider_response", "Pi Durable requires an OpenAI-compatible model");
  }
  const started = performance.now();
  const limits = limitsSchema.parse({ ...defaultLimits, ...run.limits });
  const allowed = (path: string) => reviewablePath(path) && policy.allowed(path);
  const { inventory, patches, changed, blocked } = await collectDurableChanges({
    repository, base, head, changes, baseTree, headTree, allowed,
  });

  const paths = [...changed.keys()];
  const summarySettings = policy.summary(paths);
  const unresolvedBeforeModel = inventory.filter(({ kind }) => kind === "unresolved").length;
  const coverage = (reviewed: Set<string>) => inventory.map((entry) => entry.kind !== "changed" ? entry :
    reviewed.has(entry.path)
      ? { path: entry.path, kind: "reviewed" as const }
      : { path: entry.path, kind: "unresolved" as const, reason: "investigation did not cover the full diff" });

  if (!paths.length) {
    return {
      patches, inspectedPatches: [], snippets: [], response: unresolvedBeforeModel ? incompleteResponse : {
        ...incompleteResponse, summary: "No changed source lines to review.", reviewReadiness: 5,
      },
      coverage: coverage(new Set()),
      skipped: unresolvedBeforeModel, reviewed: 0, incomplete: false, summarySettings,
    };
  }

  const canRead = (path: string) => allowed(path) && !blocked.has(path);
  const readTree = new Map([...headTree].filter(([path]) => canRead(path)));
  const guidanceTree = new Map([...rulesTree].filter(([path]) => canRead(path)));
  const guidance = await rulesFor(repository, guidanceTree, paths);
  const knowledge = [
    ...(options.knowledge ?? []),
    ...policy.customContextItems(paths),
    ...await policy.contextFiles(repository, readTree, paths),
    ...await repositoryKnowledge(repository, guidanceTree, canRead),
  ].slice(0, 6).map(({ title, content }) => ({ title: title.slice(0, 120), content: content.slice(0, 2_000) }));
  const visibleInventory = inventory.map((entry) =>
    entry.kind === "unresolved" && entry.reason === "source path restrictions"
      ? { ...entry, path: "(withheld)" }
      : entry);
  const prompt = JSON.stringify({
    question: "Which concrete regressions does this change introduce?",
    inventory: inventoryPage(visibleInventory, 0),
    rules: [...guidance, ...policy.rules(paths)].slice(0, 20).map(({ appliesTo, content }) => ({
      appliesTo: appliesTo.slice(0, 20),
      content: content.slice(0, 2_000),
    })),
    knowledge,
    ciEvidence: options.ciEvidence?.slice(0, 6_000),
    diagramRequested: summarySettings.sections.diagram.enabled,
    extrasRequested: options.extras === true,
  });
  const { model, baseUrl, headers = {} } = options.provider;
  const fixedHeaders = Object.entries(headers)
    .filter(([key]) => key.toLowerCase() !== "x-opencode-session")
    .sort(([a], [b]) => a.localeCompare(b));
  const runKey = createHash("sha256").update(JSON.stringify([
    "pi-review-v1", run.scope, run.generation, base, head, policyRef,
    model, baseUrl, fixedHeaders, limits, investigationInstructions, prompt,
  ])).digest("hex");
  const tools = snapshotReviewTools({ inventory: visibleInventory, changed, tree: readTree, repositoryPath: repository.path });
  options.record?.("index", performance.now() - started);
  const modelStarted = performance.now();
  const reportProgress = (reviewed: string[], active?: string) => options.onReviewerProgress?.({
    totalFiles: paths.length,
    files: paths.slice(0, 300),
    activeFiles: active ? [active] : [],
    reviewedFileCount: reviewed.length,
    reviewedFiles: reviewed.slice(0, 300),
    draftFindings: [],
    activeDiffs: [],
  });
  reportProgress([]);
  try {
    options.signal?.throwIfAborted();
    const investigation = await runDurableInvestigation({
      directory: join(run.storageRoot, runKey),
      provider: options.provider,
      instructions: investigationInstructions,
      prompt,
      tools: tools.tools,
      limits,
      signal: options.signal,
      onText: options.onModelText,
      onToolResult: ({ name, arguments: args }) => {
        options.onModelActivity?.();
        if (name === "read_diff" && typeof args === "object" && args !== null &&
            "path" in args && typeof args.path === "string" && changed.has(args.path)) {
          reportProgress([], args.path);
        }
      },
    });
    options.signal?.throwIfAborted();
    const { complete, shown, snippets } = evidenceFromTools(
      investigation.toolResults.map(({ result }) => result), changed,
    );
    const inspectedPatches = patches.map((patch) => {
      const lines = shown.get(patch.file.path) ?? [];
      return {
        ...patch,
        left: new Map(lines.filter(({ side }) => side === "LEFT").map(({ line, code }) => [line, code])),
        right: new Map(lines.filter(({ side }) => side === "RIGHT").map(({ line, code }) => [line, code])),
      };
    });
    const response = parseResponse(investigation.text);
    const verifiedPaths = new Set(response?.reviewedPaths.filter((path) => complete.has(path)));
    reportProgress([...verifiedPaths]);
    return {
      patches, inspectedPatches, snippets, response: response ?? incompleteResponse, summarySettings,
      coverage: coverage(verifiedPaths),
      skipped: unresolvedBeforeModel + paths.length - verifiedPaths.size,
      reviewed: verifiedPaths.size,
      incomplete: investigation.incomplete,
    };
  } finally {
    await tools.close();
    options.record?.("model", performance.now() - modelStarted);
    // Best effort, and after this run's session closed: a sweep that ran first could delete a stale session it is about
    // to open, losing its budget deadline and its ledger.
    await expireDurableReviews(run.storageRoot).catch(() => undefined);
  }
}

function parseResponse(text: string) {
  const unwrapped = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1");
  try {
    return investigationResponse.safeParse(JSON.parse(unwrapped)).data;
  } catch {
    return undefined;
  }
}
