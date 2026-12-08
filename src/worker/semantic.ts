import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { dataDir } from './config.ts';
import {
  createEmbedder, embeddingProviderFromEnv, indexSnapshot, searchSemantic as searchIndex,
  type Embedder, type SemanticHit,
} from '../review/semantic.ts';
import { ReviewEngineError } from '../review/types.ts';
import type { SemanticSearch } from '../review/context.ts';

// Worker side of the semantic index. Everything stays in the worker data
// dir; these functions never call the coordinator.

const INDEX_BUDGET_MS = 3 * 60 * 1000;
let reportedConfig: string | undefined;

/** The configured embedder, or undefined when `EMBEDDING_PROVIDER` is unset or invalid. */
export function configuredEmbedder(env: Record<string, string | undefined> = process.env): Embedder | undefined {
  try {
    const provider = embeddingProviderFromEnv(env);
    return provider ? createEmbedder(provider) : undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'invalid embedding settings';
    if (reportedConfig !== message) console.warn(`Semantic index disabled: ${message}. Keyword search stays in use.`);
    reportedConfig = message;
    return undefined;
  }
}

export function semanticIndexPath(owner: string, repo: string): string {
  return join(dataDir, 'index', `${owner.toLowerCase()}.${repo.toLowerCase()}.semantic.sqlite`);
}

/** The keyword (FTS5) index of a repository, next to the semantic index. */
export function keywordIndexPath(owner: string, repo: string): string {
  mkdirSync(join(dataDir, 'index'), { recursive: true, mode: 0o700 });
  return join(dataDir, 'index', `${owner.toLowerCase()}.${repo.toLowerCase()}.sqlite`);
}

/**
 * Semantic search for the shared retriever (review context, PR chat, code
 * tour), or undefined when no embedding provider is configured, which leaves
 * keyword search as the only retrieval.
 */
export function semanticRetriever(owner: string, repo: string, embedder = configuredEmbedder()): SemanticSearch | undefined {
  if (!embedder) return undefined;
  return (query, k, options) => searchSemantic(owner, repo, query, k, { ...options, embedder });
}

/**
 * Embeds new or changed source files of the snapshot. Never throws for
 * provider or index errors: it logs and leaves keyword (FTS5) retrieval as the
 * only source. It rethrows only when `signal` is aborted.
 */
export async function updateSemanticIndex(
  owner: string,
  repo: string,
  snapshot: { repositoryPath: string; head: string; base?: string; policyRef?: string },
  signal?: AbortSignal,
  embedder = configuredEmbedder(),
): Promise<void> {
  if (!embedder) return;
  try {
    mkdirSync(join(dataDir, 'index'), { recursive: true, mode: 0o700 });
    const stats = await indexSnapshot({
      repositoryPath: snapshot.repositoryPath, head: snapshot.head, base: snapshot.base, policyRef: snapshot.policyRef,
      indexPath: semanticIndexPath(owner, repo), embedder, signal, budgetMs: INDEX_BUDGET_MS,
    });
    if (stats.incomplete) console.info(`Semantic index for ${owner}/${repo} is partly built; the next review continues it.`);
  } catch (error) {
    if (signal?.aborted) throw error;
    const code = error instanceof ReviewEngineError ? error.code : 'index_failed';
    console.warn(`Semantic index update failed for ${owner}/${repo} (${code}). The review uses keyword search only.`);
  }
}

/**
 * Semantic search over a repository's index. Returns [] when no provider is
 * configured, the index is empty or was built with another model, or the
 * provider fails.
 */
export async function searchSemantic(
  owner: string,
  repo: string,
  query: string,
  k = 8,
  options: { exclude?: Iterable<string>; signal?: AbortSignal; embedder?: Embedder } = {},
): Promise<SemanticHit[]> {
  const embedder = options.embedder ?? configuredEmbedder();
  if (!embedder) return [];
  try {
    mkdirSync(join(dataDir, 'index'), { recursive: true, mode: 0o700 });
    return await searchIndex(semanticIndexPath(owner, repo), embedder, query, k, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const code = error instanceof ReviewEngineError ? error.code : 'search_failed';
    console.warn(`Semantic search failed for ${owner}/${repo} (${code}). Falling back to keyword search.`);
    return [];
  }
}
