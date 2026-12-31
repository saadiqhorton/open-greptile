import { performance } from "node:perf_hooks";
import { Repository, type Patch } from "./git.ts";
import { filterReason, type PullRequestFacts } from "./filters.ts";
import {
  diffQuery, questionTerms, repositoryKnowledge, retrieveContext, rulesFor, searchTerms, snapshotKey, sourceAllowed,
  SourceIndex, type ContextSnippet, type SemanticSearch,
} from "./context.ts";
import { buildReviewDiff } from "./diff.ts";
import { ReviewPolicy, type ReviewSettings } from "./policy.ts";
import { answerReviewQuestion, modelReview, type ModelResponse } from "./providers.ts";
import { severityRank, severityWeight } from "./severity.ts";
import { defaultSummarySettings } from "./summary.ts";
import type { Finding, InlineFinding, ReviewerProgress, ReviewOptions, ReviewResult } from "./types.ts";
import { riskLevels } from "../worker/auto-approve.ts";
import { profileFor } from "./tiers.ts";
import { verifyFindings } from "./tier-verify.ts";

export { answerReviewQuestion } from "./providers.ts";
export { ReviewEngineError } from "./types.ts";
export type { Finding, InlineFinding, Provider, ReviewOptions, ReviewResult } from "./types.ts";
export type { PullRequestFacts } from "./filters.ts";
export { filterReason } from "./filters.ts";
export type { ReviewDiff, ReviewDiffFile } from "./diff.ts";
export type { SemanticSearch } from "./context.ts";

const MAX_CONTEXT_CHARS = 12000;
const MAX_LIVE_ACTIVE_DIFF_BYTES = 12 * 1024;
// A single source line larger than one request cannot be safely split because
// model citations must match the complete original line exactly.
const MAX_REVIEW_LINE_CHARS = 6000;
// Per changed file: the keyword search returns up to this many snippets.
const SNIPPETS_PER_FILE = 4;
const MAX_CHAT_SNIPPETS = 6;
const MAX_CHAT_CONTEXT_CHARS = 4000;
const MAX_DIAGRAM_SOURCE = 8_000;

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let result = "";
  let usedBytes = 0;
  for (const character of value) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (usedBytes + bytes > maxBytes) break;
    result += character;
    usedBytes += bytes;
  }
  return result;
}

interface ChangedLine {
  path: string;
  side: "RIGHT" | "LEFT";
  line: number;
  code: string;
}

/**
 * Decides, before any index or model work, whether this pull request should be
 * reviewed at all (P2-03, P2-04). Returns the reason it was skipped, formatted
 * for the dashboard, or undefined when the review should run.
 *
 * The policy is read from the pull request's base commit, like the review's own
 * rules, so a pull request cannot change the filters that judge it.
 */
export async function reviewPreflight(options: {
  repositoryPath: string;
  head: string;
  policyRef?: string;
  settingsDefaults?: readonly ReviewSettings[];
  facts?: PullRequestFacts;
  draft?: boolean;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const repository = new Repository(options.repositoryPath, options.signal);
  const policy = new ReviewPolicy();
  const ref = options.policyRef ?? options.head;
  await policy.load(repository, await repository.tree(ref), options.settingsDefaults);
  if (options.draft && !policy.reviewDrafts()) return "draft";
  const match = policy.filter(options.facts ?? {});
  return match && filterReason(match);
}

export async function runReview(options: ReviewOptions & { include?: readonly string[] }): Promise<ReviewResult> {
  const repository = new Repository(options.repositoryPath, options.signal);
  // CLI --include names changed files that the sensitive-path filter would otherwise hold back.
  const included = new Set(options.include ?? []);
  const reviewablePath = (path: string) => included.has(path) || sourceAllowed(path);
  const [base, head] = await Promise.all([repository.resolve(options.base), repository.resolve(options.head)]);
  const policyRef = options.policyRef ? await repository.resolve(options.policyRef) : base;
  const [changes, baseTree, headTree, policyTree] = await Promise.all([
    repository.changes(base, head), repository.tree(base), repository.tree(head),
    policyRef === base ? undefined : repository.tree(policyRef),
  ]);
  const rulesTree = policyTree ?? baseTree;
  const policy = new ReviewPolicy();
  await policy.load(repository, rulesTree, options.settingsDefaults);
  const knowledgeOverview = trackedOverview(head, [...headTree.keys()]
    .filter((path) => reviewablePath(path) && policy.allowed(path)));
  const tier = options.tier ?? "BASE";
  const profile = profileFor(tier, options.provider, options);
  if (profile.durable && options.durable) {
    const { investigateChanges } = await import("./durable-review.ts");
    const result = await investigateChanges({
      run: options.durable, options: { ...options, provider: profile.provider }, repository, base, head, policyRef, policy, changes, baseTree, headTree, rulesTree, reviewablePath,
    });
    const verified = verifyResult(
      result.inspectedPatches, result.snippets, result.response, policy, 0, 0, options.extras === true, result.summarySettings, reviewablePath,
    );
    return {
      ...verified,
      ...(result.skipped || result.incomplete ? {
        summary: result.skipped
          ? `${verified.summary} Coverage remains incomplete for ${result.skipped} changed files.`
          : `${verified.summary} The investigation did not finish within its configured limits.`,
        verdict: "incomplete",
        confidence: Math.min(3, verified.confidence),
      } : {}),
      filesReviewed: result.reviewed,
      coverage: result.coverage,
      knowledgeOverview,
      diff: buildReviewDiff(result.patches, result.skipped),
      tier,
    };
  }
  const patches: Patch[] = [];
  let skipped = 0;

  for (const file of changes) {
    if (!policy.allowed(file.path) || !policy.allowed(file.basePath)) continue;
    const size = Math.max(baseTree.get(file.basePath)?.size ?? 0, headTree.get(file.path)?.size ?? 0);
    if (!reviewablePath(file.path) || !reviewablePath(file.basePath)) {
      skipped++;
      continue;
    }
    const patch = await repository.patch(base, head, file);
    if (patch.text.includes("\0") || patch.text.includes("\uFFFD")) {
      skipped++;
      continue;
    }
    if (!patch.left.size && !patch.right.size) {
      if (patch.text.includes("Binary files ") || !size) skipped++;
      continue;
    }
    patches.push(patch);
  }

  const batchChars = profile.batchChars;
  const { batches, oversizedLines } = reviewBatches(patches, batchChars);
  const skippedLines = oversizedLines.length;
  skipped += new Set(oversizedLines.map(({ path }) => path)).size;

  if (patches.length === 0) {
    return {
      summary: skipped ? coverageSummary(skipped, skippedLines) : "No changed source lines to review.",
      verdict: skipped ? "incomplete" : "clean",
      confidence: skipped ? 0 : 5,
      findings: [],
      outsideDiff: [],
      filesReviewed: 0,
      knowledgeOverview,
      summarySettings: policy.summary(changes.flatMap(({ path, basePath }) => [path, basePath])),
      diff: buildReviewDiff([], skipped),
      tier,
    };
  }

  let snippets: ContextSnippet[] = [];
  const batchContexts: ContextSnippet[][] = [];
  const related: Array<{ label: string; snippets: ContextSnippet[] }> = [];
  const terms = [...new Set(patches.flatMap(searchTerms))].slice(0, 32);
  // The index stage covers building this snapshot's retrieval indexes and the
  // context search itself, which is what the three-minute budget spends on disk.
  const indexStarted = performance.now();
  const index = new SourceIndex(options.indexPath, snapshotKey(head));
  try {
    await index.update(repository, headTree, (path) => policy.allowed(path));
    for (const batch of batches) {
      const batchPatches = patchesForBatch(patches, batch);
      const context = await retrieveContext({
        index,
        keyword: batchPatches.map((patch) => ({ terms: searchTerms(patch), exclude: patch.file.path })),
        perSearch: SNIPPETS_PER_FILE,
        semantic: options.semantic && { search: options.semantic, query: diffQuery(batchPatches) },
        changedPaths: batchPatches.flatMap(({ file }) => [file.path, file.basePath]),
        allowed: (path) => policy.allowed(path),
        maxSnippets: SNIPPETS_PER_FILE * Math.max(1, batchPatches.length),
        maxChars: MAX_CONTEXT_CHARS,
        signal: options.signal,
      });
      batchContexts.push(context);
      snippets.push(...context);
    }
  } finally {
    index.close();
  }

  for (const entry of options.relatedRepositories?.slice(0, 4) ?? []) {
    const relatedIndex = new SourceIndex();
    try {
      const checkout = new Repository(entry.repositoryPath, options.signal);
      const ref = await checkout.resolve(entry.ref ?? "HEAD");
      await relatedIndex.update(checkout, await checkout.tree(ref));
      related.push({ label: entry.label, snippets: relatedIndex.search(terms, "", 2) });
    } finally {
      relatedIndex.close();
    }
  }
  options.record?.("index", performance.now() - indexStarted);

  const reviewedPaths = patches.map(({ file }) => file.path);
  const customRules = new Map<string, { path: string; content: string; appliesTo: string[] }>();
  for (const path of reviewedPaths) {
    for (const { id, body } of options.customRules?.(path) ?? []) {
      const rule = customRules.get(id) ?? { path: `custom-rule:${id}`, content: body, appliesTo: [] };
      rule.appliesTo.push(path);
      customRules.set(id, rule);
    }
  }
  // Capped like the repository's own rules, so a large rule store cannot flood the prompt.
  const rules = [...await rulesFor(repository, rulesTree, reviewedPaths), ...policy.rules(reviewedPaths), ...[...customRules.values()].slice(0, 20)];
  // Organization risk definitions come first so the six-item cap never drops them (APPR-21).
  const riskDefinitions = policy.riskDefinitions();
  const knowledge = [
    ...(riskDefinitions ? [{ title: "Risk definitions", content: riskDefinitions }] : []),
    ...(options.knowledge ?? []),
    ...policy.customContextItems(reviewedPaths),
    ...await policy.contextFiles(repository, headTree, reviewedPaths),
    ...await repositoryKnowledge(repository, rulesTree, (path) => policy.allowed(path)),
  ].slice(0, 6).map(({ title, content }) => ({
    title: title.slice(0, 120),
    // Settings accepts risk definitions up to its own limit, so they are not cut to the size of a background note.
    content: content === riskDefinitions ? content : content.slice(0, 2000),
  }));
  const summarySettings = policy.summary(patches.map(({ file }) => file.path));
  const modelStarted = performance.now();
  const batchProgress = { total: batches.length, completed: 0, active: 0 };
  const reportBatchProgress = () => options.onModelBatchProgress?.({ ...batchProgress });
  const changedPaths = [...new Set(patches.map(({ file }) => file.path))];
  const pathsByBatch = batches.map((batch) => new Set(patchesForBatch(patches, batch).map(({ file }) => file.path)));
  const batchesByPath = new Map<string, number>();
  for (const paths of pathsByBatch) {
    for (const path of paths) batchesByPath.set(path, (batchesByPath.get(path) ?? 0) + 1);
  }
  const activeBatches = new Map<number, Patch[]>();
  const completedBatches = new Set<number>();
  const draftFindings = new Map<string, ReviewerProgress["draftFindings"][number]>();
  const reportReviewerProgress = () => {
    if (!options.onReviewerProgress) return;
    const activePaths = new Set(pathsByBatch.flatMap((paths, index) => activeBatches.has(index) ? [...paths] : []));
    const reviewedFiles = changedPaths.filter((path) => {
      let completed = 0;
      pathsByBatch.forEach((paths, index) => {
        if (paths.has(path) && completedBatches.has(index)) completed++;
      });
      return completed > 0 && completed === batchesByPath.get(path);
    });
    const activeDiffByPath = new Map<string, string>();
    for (const patchesInBatch of activeBatches.values()) {
      for (const patch of patchesInBatch) activeDiffByPath.set(patch.file.path, patch.text);
    }
    let activeDiffBudget = MAX_LIVE_ACTIVE_DIFF_BYTES;
    const activeDiffs: ReviewerProgress["activeDiffs"] = [];
    for (const path of activePaths) {
      const diff = activeDiffByPath.get(path);
      if (diff === undefined || activeDiffBudget <= 0) continue;
      const boundedPath = truncateUtf8(path, Math.min(512, activeDiffBudget));
      const pathBytes = Buffer.byteLength(boundedPath, "utf8");
      const boundedDiff = truncateUtf8(diff, activeDiffBudget - pathBytes);
      const usedBytes = Buffer.byteLength(boundedDiff, "utf8");
      if (!pathBytes && !usedBytes) continue;
      activeDiffs.push({ path: boundedPath, diff: boundedDiff });
      activeDiffBudget -= pathBytes + usedBytes;
    }
    options.onReviewerProgress({
      totalFiles: changedPaths.length,
      files: changedPaths.slice(0, 300).map((path) => truncateUtf8(path, 512)),
      activeFiles: [...activePaths].map((path) => truncateUtf8(path, 512)),
      reviewedFileCount: reviewedFiles.length,
      reviewedFiles: reviewedFiles.map((path) => truncateUtf8(path, 512)),
      draftFindings: [...draftFindings.values()]
        .sort((first, second) => severityRank[first.severity] - severityRank[second.severity])
        .slice(0, 5),
      activeDiffs,
    });
  };
  reportBatchProgress();
  reportReviewerProgress();
  let verifierDropped = 0;
  const responses = await runBounded(batches, options.batchConcurrency ?? 2, options.signal, async (batch, index, signal) => {
    batchProgress.active++;
    const batchPatches = patchesForBatch(patches, batch);
    activeBatches.set(index, batchPatches);
    reportBatchProgress();
    reportReviewerProgress();
    let succeeded = false;
    try {
      let response = await modelReview(profile.provider, JSON.stringify({
      changedLines: batch,
      patches: batchPatches.filter(({ text }) => text.length <= batchChars)
        .map(({ file, text }) => ({ path: file.path, diff: text })),
      context: batchContexts[index] ?? [],
      related,
      rules: rules.filter((rule) => rule.appliesTo.some((path) => batchPatches.some(({ file }) => path === file.path || path === file.basePath))),
      knowledge,
      ciEvidence: options.ciEvidence?.slice(0, 6000),
      diagramRequested: summarySettings.sections.diagram.enabled && index === 0,
      extrasRequested: options.extras === true && index === 0,
      }), signal, batches.length === 1 && options.onModelText ? {
        onModelText: (text, reset, channel) => options.onModelText?.(text, reset, channel),
      } : batches.length > 1 && options.onModelActivity ? {
        onModelText: () => options.onModelActivity?.(),
        // Always stream: a streamed call that goes silent is caught as stalled and resent
        // within 90 s, where a buffered one can only time out after the whole budget.
      } : { onModelText: () => {} });
      if (profile.verify && response.findings.length) {
        const verified = await verifyFindings(profile.provider, response.findings,
          // A finding on a removed line of a renamed file carries the old path, so fall back to the previous name.
          (path) => (batchPatches.find(({ file }) => file.path === path) ?? batchPatches.find(({ file }) => file.basePath === path))?.text ?? "", signal);
        verifierDropped += verified.dropped;
        response = { ...response, findings: verified.findings };
      }
      succeeded = true;
      for (const finding of response.findings) {
        const title = finding.title.trim().slice(0, 180);
        const body = finding.body.trim().slice(0, 2000);
        if (!title || !body) continue;
        const projected = {
          path: finding.path.slice(0, 512),
          line: finding.line,
          severity: finding.severity,
          title,
          body,
          ...(typeof finding.suggestion === "string" && finding.suggestion
            ? { suggestion: finding.suggestion.slice(0, 1000) }
            : {}),
        };
        const key = `${projected.path}\0${projected.line}\0${projected.title.toLowerCase()}`;
        if (draftFindings.has(key) || draftFindings.size < 20) draftFindings.set(key, projected);
      }
      return response;
    } finally {
      activeBatches.delete(index);
      if (succeeded) completedBatches.add(index);
      batchProgress.active--;
      batchProgress.completed++;
      reportBatchProgress();
      reportReviewerProgress();
    }
  });
  if (verifierDropped) console.warn(`Finding verification dropped ${verifierDropped} unsupported findings.`);
  const result = mergeResponses(responses);
  options.record?.("model", performance.now() - modelStarted);

  return {
    ...verifyResult(patches, snippets, result, policy, skipped, skippedLines, options.extras === true, summarySettings, reviewablePath),
    tier,
    // Every touched directory has a say, including through ignored files and old rename paths (APPR-15).
    autoApprove: policy.autoApprove(changes.flatMap(({ path, basePath }) => [path, basePath])),
    knowledgeOverview,
    // The reviewed patch travels with the review so the dashboard can show it, and stays on this worker.
    diff: buildReviewDiff(patches, skipped, reviewablePath),
  };
}

function reviewBatches(patches: Patch[], batchChars: number): { batches: ChangedLine[][]; oversizedLines: ChangedLine[] } {
  const batches: ChangedLine[][] = [];
  const oversizedLines: ChangedLine[] = [];
  let batch: ChangedLine[] = [];
  let used = 0;

  for (const patch of patches) {
    const changed: ChangedLine[] = [
      ...[...patch.right].map(([line, code]) => ({ path: patch.file.path, side: "RIGHT" as const, line, code })),
      ...[...patch.left].map(([line, code]) => ({ path: patch.file.basePath, side: "LEFT" as const, line, code })),
    ].sort((first, second) => first.line - second.line || first.side.localeCompare(second.side));
    for (const change of changed) {
      const size = JSON.stringify(change).length;
      if (size > MAX_REVIEW_LINE_CHARS) {
        oversizedLines.push(change);
        continue;
      }
      if (batch.length && used + size > batchChars) {
        batches.push(batch);
        batch = [];
        used = 0;
      }
      batch.push(change);
      used += size;
    }
  }
  if (batch.length) batches.push(batch);
  return { batches, oversizedLines };
}

function patchesForBatch(patches: Patch[], batch: ChangedLine[]): Patch[] {
  const paths = new Set(batch.map(({ path }) => path));
  return patches.filter(({ file }) => paths.has(file.path) || paths.has(file.basePath));
}

function mergeResponses(responses: ModelResponse[]): ModelResponse {
  return {
    summary: responses.map(({ summary }) => summary.trim()).filter(Boolean).join(" ").slice(0, 1200) ||
      "Reviewed the changed source and relevant repository context.",
    findings: responses.flatMap(({ findings }) => findings),
    reviewReadiness: Math.min(5, ...responses.map(({ reviewReadiness }) => reviewReadiness)),
    // One unassessed batch leaves the whole review unassessed; otherwise the highest batch level stands (APPR-20).
    riskLevel: responses.some(({ riskLevel }) => riskLevel == null) ? null
      : riskLevels[Math.max(...responses.map(({ riskLevel }) => riskLevels.indexOf(riskLevel!)))],
    diagram: responses.find(({ diagram }) => diagram)?.diagram ?? null,
    draftTests: responses.find(({ draftTests }) => draftTests)?.draftTests ?? null,
  };
}

async function runBounded<T, R>(
  items: T[],
  concurrency: number,
  parentSignal: AbortSignal | undefined,
  run: (item: T, index: number, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  const results = new Array<R>(items.length);
  let cursor = 0;
  let failure: { error: unknown } | undefined;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failure && !signal.aborted) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await run(items[index], index, signal);
      } catch (error) {
        failure ??= { error };
        controller.abort(error);
        return;
      }
    }
  });
  await Promise.allSettled(workers);
  if (failure) throw failure.error;
  signal.throwIfAborted();
  return results;
}

function coverageSummary(skippedFiles: number, skippedLines: number): string {
  const fileText = `${skippedFiles} changed file(s) have incomplete review coverage.`;
  if (skippedLines) {
    return `Review incomplete: ${skippedLines} changed line(s) were too large to send to the model. ${fileText}`;
  }
  return `Review incomplete: ${fileText} These files were outside the review limits because they contain secret or non-text content.`;
}

export async function answerPullRequestQuestion(options: {
  repositoryPath: string;
  base: string;
  head: string;
  policyRef?: string;
  provider: import("./types.ts").Provider;
  question: string;
  review: Pick<ReviewResult, "summary" | "verdict" | "confidence" | "findings" | "outsideDiff">;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  selectedFinding?: number;
  /** Keyword index file; an in-memory index is built when omitted. */
  indexPath?: string;
  /** Optional semantic search, fused with keyword search like review context. */
  semantic?: SemanticSearch;
  /** What the source search looks for: the question (chat, default) or the diff (code tour). */
  searchFrom?: "question" | "diff";
  /** Dashboard review settings under the repository's own config (see ReviewOptions.settingsDefaults). */
  settingsDefaults?: readonly ReviewSettings[];
  signal?: AbortSignal;
}): Promise<string> {
  const repository = new Repository(options.repositoryPath, options.signal);
  const [base, head] = await Promise.all([repository.resolve(options.base), repository.resolve(options.head)]);
  const changes = await repository.changes(base, head);
  const diffs: Array<{ path: string; status: string; patch: string }> = [];
  const patches: Patch[] = [];
  let used = 0;
  for (const change of changes.slice(0, 20)) {
    if (!sourceAllowed(change.path)) continue;
    const patch = await repository.patch(base, head, change);
    const remaining = 8_000 - used;
    if (remaining <= 0) break;
    const content = patch.text.slice(0, remaining);
    diffs.push({ path: change.path, status: change.status, patch: content });
    patches.push(patch);
    used += content.length;
  }
  const findings = [...options.review.findings, ...options.review.outsideDiff];
  const selected = options.selectedFinding === undefined ? undefined : findings[options.selectedFinding];
  const sources = await questionContext(repository, base, head, patches, changes.flatMap(({ path, basePath }) => [path, basePath]), {
    ...options,
    query: options.searchFrom === "diff"
      ? diffQuery(patches)
      : [options.question, selected && `${selected.path} ${selected.title}`].filter(Boolean).join("\n"),
  });
  const context = JSON.stringify({
    review: {
      summary: options.review.summary,
      verdict: options.review.verdict,
      confidence: options.review.confidence,
      findings: findings.slice(0, 12),
      selectedFinding: selected,
    },
    changedFiles: diffs,
    recentChat: options.history?.slice(-8).map((message) => ({
      role: message.role,
      content: message.content.slice(0, 1200),
    })),
  });
  return answerReviewQuestion(options.provider, {
    question: options.question,
    comment: selected ? `Question is focused on ${selected.path}:${selected.line} — ${selected.title}` : "Question is about the pull request as a whole.",
    context,
    sources,
    signal: options.signal,
  });
}

/** Repository source for PR chat and the code tour, from the same retriever as review context. */
async function questionContext(
  repository: Repository,
  base: string,
  head: string,
  patches: Patch[],
  changedPaths: string[],
  options: { policyRef?: string; indexPath?: string; semantic?: SemanticSearch; searchFrom?: "question" | "diff"; query: string; signal?: AbortSignal; settingsDefaults?: readonly ReviewSettings[] },
): Promise<ContextSnippet[]> {
  try {
    const policyRef = options.policyRef ? await repository.resolve(options.policyRef) : base;
    const [headTree, policyTree] = await Promise.all([repository.tree(head), repository.tree(policyRef)]);
    const policy = new ReviewPolicy();
    await policy.load(repository, policyTree, options.settingsDefaults);
    const index = new SourceIndex(options.indexPath, snapshotKey(head));
    try {
      await index.update(repository, headTree, (path) => policy.allowed(path));
      const patchSearches = patches.map((patch) => ({ terms: searchTerms(patch), exclude: patch.file.path }));
      return await retrieveContext({
        index,
        keyword: options.searchFrom === "diff" ? patchSearches : [{ terms: questionTerms(options.query), exclude: "" }, ...patchSearches],
        perSearch: 2,
        semantic: options.semantic && { search: options.semantic, query: options.query },
        changedPaths,
        allowed: (path) => policy.allowed(path),
        maxSnippets: MAX_CHAT_SNIPPETS,
        maxChars: MAX_CHAT_CONTEXT_CHARS,
        signal: options.signal,
      });
    } finally {
      index.close();
    }
  } catch (error) {
    if (options.signal?.aborted) throw error;
    console.warn("Source context for the PR question is unavailable. Answering from the diff and review only.");
    return [];
  }
}

function verifyResult(
  patches: Patch[],
  context: ContextSnippet[],
  response: ModelResponse,
  policy: ReviewPolicy,
  skipped: number,
  skippedLines: number,
  extras: boolean,
  summarySettings = defaultSummarySettings(),
  reviewablePath: (path: string) => boolean = sourceAllowed,
): ReviewResult {
  const findings: InlineFinding[] = [];
  const outsideDiff: Finding[] = [];
  const seen = new Set<string>();
  let rejected = 0;
  let nitpicks = 0;
  const sorted = [...response.findings].sort((a, b) => severityRank[a.severity] - severityRank[b.severity]).slice(0, 100);

  for (const finding of sorted) {
    if (findings.length + outsideDiff.length >= 5) break;
    if (!finding.title.trim() || !finding.body.trim()) continue;
    if (!reviewablePath(finding.path) || finding.line <= 0 || !finding.evidence.trim()) {
      rejected++;
      continue;
    }

    const patch = finding.side === "LEFT"
      ? patches.find(({ file }) => file.basePath === finding.path)
      : patches.find(({ file }) => file.path === finding.path);
    let code: string | undefined;
    if (finding.side === "OUTSIDE") {
      for (const chunk of context) {
        if (chunk.path !== finding.path || finding.line < chunk.start) continue;
        code = chunk.content.split("\n")[finding.line - chunk.start];
        if (code !== undefined) break;
      }
    } else {
      code = (finding.side === "RIGHT" ? patch?.right : patch?.left)?.get(finding.line);
    }
    if (code === undefined || code.trim() !== finding.evidence.trim()) {
      rejected++;
      continue;
    }
    if (severityRank[finding.severity] > severityRank[policy.minimumSeverity(finding.path)]) continue;
    // Comment types and nitpicks are applied after the citation and severity
    // checks, so a disabled type never reaches the store, the dashboard or the
    // published body (P2-05). A finding that fails validation is still counted
    // as unverified rather than hidden by a comment setting.
    if (!policy.commentTypes(finding.path).has(finding.category)) continue;
    if (finding.nitpick) {
      if (nitpicks >= policy.nitpickLimit(finding.path)) continue;
      nitpicks++;
    }
    const key = JSON.stringify([finding.path, finding.side, finding.line]);
    if (seen.has(key)) continue;
    seen.add(key);

    const source = suggestionText(finding.suggestion);
    // A replacement longer than the stored cap is cut for storage, so it must
    // never stay marked as a one-click applicable edit.
    const suggestion = source?.slice(0, 1000);
    const replacement = source !== undefined && source === suggestion;
    const normalized: Finding = {
      path: finding.path,
      line: finding.line,
      severity: finding.severity,
      title: finding.title.trim().slice(0, 180),
      body: finding.body.trim().slice(0, 2000),
      // Learning groups votes by comment type, so it travels with the finding.
      category: finding.category,
      suggestion,
      // A stored review without this flag keeps its suggestion as plain text.
      ...(suggestion && replacement && finding.suggestionIsReplacement === true ? { suggestionIsReplacement: true } : {}),
    };
    if (finding.side === "OUTSIDE") outsideDiff.push(normalized);
    else findings.push({ ...normalized, side: finding.side });
  }

  const findingCount = findings.length + outsideDiff.length;
  const highest = Math.max(0, ...[...findings, ...outsideDiff].map(({ severity }) => severityWeight[severity]));
  const findingPenalty = highest + Math.max(0, findingCount - 1);
  const hasFindings = highest > 0;
  const summary = response.summary.trim().slice(0, 1200) || "Reviewed the changed source and relevant repository context.";
  const coverage = skipped ? ` ${coverageSummary(skipped, skippedLines)}` : "";
  const unverified = rejected ? ` ${rejected} model finding(s) lacked verified source citations.` : "";

  return {
    summary: summary + coverage + unverified,
    verdict: hasFindings ? "findings" : skipped || rejected ? "incomplete" : "clean",
    // The model judges complexity and fit with repository patterns. Verified
    // issues can only lower that rating, and incomplete coverage cannot read as
    // safe to merge. The exact scoring formula is not public.
    confidence: Math.min(
      response.reviewReadiness,
      Math.max(0, 5 - findingPenalty),
      skipped || rejected ? 3 : 5,
    ),
    findings,
    outsideDiff,
    filesReviewed: patches.length,
    // Undefined when the model gave no level, so a risk ceiling withholds approval (APPR-18).
    riskLevel: response.riskLevel ?? undefined,
    // The renderer (GitHub) and the dashboard decide whether the source is safe
    // and small enough to draw; oversized or unsafe source degrades to text.
    diagram: (extras || summarySettings.sections.diagram.enabled) &&
      /^(?:sequenceDiagram|erDiagram|classDiagram|flowchart|graph)\b/.test(response.diagram?.trim() ?? "")
      ? response.diagram?.trim().slice(0, MAX_DIAGRAM_SOURCE)
      : undefined,
    draftTests: extras ? response.draftTests?.trim().slice(0, 4000) || undefined : undefined,
    summarySettings,
  };
}

/**
 * Keeps the replacement's leading indentation, because a one-click suggestion is
 * applied as source. Only blank lines at the ends are dropped.
 */
export function suggestionText(value: string | null | undefined) {
  if (!value) return undefined;
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const text = lines.join("\n");
  return text.trim() ? text : undefined;
}

export function trackedOverview(head: string, paths: string[]): string {
  const groups = new Map<string, { count: number; examples: string[] }>();
  const tests: string[] = [];
  const docs: string[] = [];
  for (const path of paths) {
    const split = path.split("/");
    const directory = split.length > 1 ? split[0] : "(root)";
    const group = groups.get(directory) ?? { count: 0, examples: [] };
    group.count++;
    if (group.examples.length < 3) group.examples.push(path);
    groups.set(directory, group);
    if (tests.length < 12 && /(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)|\.(?:test|spec)\.[^/]+$/i.test(path)) tests.push(path);
    if (docs.length < 12 && /\.mdx?$/i.test(path)) docs.push(path);
  }
  const directories = [...groups.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 18);
  const fileMap = paths
    .filter((path) => keyFilePattern.test(path))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
    .slice(0, 20);
  const glossary = glossaryEntries(paths);
  return [
    "Repository map for commit " + head.slice(0, 12),
    "Tracked files: " + paths.length,
    ...directories.map(([name, group]) => name + " (" + group.count + "): " + group.examples.join(", ")),
    ...(tests.length ? ["Test paths: " + tests.join(", ")] : []),
    ...(docs.length ? ["Documentation paths: " + docs.join(", ")] : []),
    ...(fileMap.length ? ["File map:", ...fileMap.map((path) => "- " + path)] : []),
    ...(glossary.length ? ["Glossary:", ...glossary.map(([term, meaning]) => "- " + term + ": " + meaning)] : []),
  ].join("\n").slice(0, 6000);
}

/** Well-known manifests, configuration, entry points and instruction files, listed by path in the overview's file map. */
const keyFilePattern = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|vite\.config\.[^/]+|Dockerfile|docker-compose[^/]*\.ya?ml|Makefile|README\.md|ARCHITECTURE\.md|AGENTS\.md|CLAUDE\.md|index\.[cm]?[jt]sx?|main\.[cm]?[jt]sx?|server\.[cm]?[jt]sx?|app\.[cm]?[jt]sx?|cli\.[cm]?[jt]sx?|Cargo\.toml|go\.mod|pyproject\.toml|pom\.xml|build\.gradle[^/]*)$/i;

/** Directory names with a plain meaning, in the order the glossary lists them. */
const glossaryDirectories: Array<[string, string]> = [
  ["src", "application source code"],
  ["lib", "shared helpers and libraries"],
  ["api", "HTTP API route handlers"],
  ["routes", "HTTP route definitions"],
  ["worker", "background job processing"],
  ["review", "review pipeline logic"],
  ["dashboard", "web dashboard UI"],
  ["components", "reusable UI components"],
  ["hooks", "React hooks"],
  ["convex", "Convex backend functions and schema"],
  ["migrations", "database schema migrations"],
  ["scripts", "build, release and maintenance scripts"],
  ["config", "configuration loading"],
  ["utils", "small shared helper functions"],
  ["tests", "automated tests"],
  ["test", "automated tests"],
  ["__tests__", "automated tests"],
  ["docs", "documentation"],
  ["examples", "example inputs or usage"],
];

/** The glossary terms whose directory name appears in the tracked paths, in a fixed order, at most twelve. */
function glossaryEntries(paths: string[]): Array<[string, string]> {
  const directoryNames = new Set(paths.flatMap((path) => path.split("/").slice(0, -1)));
  return glossaryDirectories.filter(([term]) => directoryNames.has(term)).slice(0, 12);
}
