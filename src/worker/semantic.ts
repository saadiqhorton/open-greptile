import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { dataDir } from './config.ts';
import { reviewDefaults } from './store.ts';
import {
  cleartextEmbeddingHost, createEmbedder, embeddingProviderFromEnv, indexSnapshot, searchSemantic as searchIndex,
  type Embedder, type SemanticHit,
} from '../review/semantic.ts';
import { ReviewEngineError } from '../review/types.ts';
import { snapshotKey, type SemanticSearch } from '../review/context.ts';

// Worker side of the semantic index. Everything stays in the worker data
// dir; these functions never call the coordinator.

const INDEX_BUDGET_MS = 3 * 60 * 1000;
let reportedConfig: string | undefined;
let reportedCleartext: string | undefined;

/** The configured embedder, or undefined when `EMBEDDING_PROVIDER` is unset or invalid. */
export function configuredEmbedder(env: Record<string, string | undefined> = process.env): Embedder | undefined {
  try {
    const provider = embeddingProviderFromEnv(env);
    if (!provider) return undefined;
    // Say this once, at startup (main.ts calls this) and on the first request after a change.
    const cleartext = cleartextEmbeddingHost(provider);
    if (cleartext && cleartext !== reportedCleartext) {
      reportedCleartext = cleartext;
      console.warn(
        `Embedding API key is sent over cleartext http to ${cleartext}. Anything on the network path can read it; ` +
        `use an https EMBEDDING_BASE_URL, or a loopback address for a local model.`,
      );
    }
    return createEmbedder(provider);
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
 * Snapshot identity for both worker indexes: the head commit. Review, chat and the code tour each pass
 * their own, so concurrent heads of one repository stay apart.
 */
export { snapshotKey };

/**
 * Semantic search for the shared retriever (review context, PR chat, code
 * tour), or undefined when no embedding provider is configured, which leaves
 * keyword search as the only retrieval. It reads the rows of one snapshot
 * only, so two heads of one repository never share snippets.
 */
export function semanticRetriever(owner: string, repo: string, snapshot: string, embedder = configuredEmbedder()): SemanticSearch | undefined {
  if (!embedder) return undefined;
  return (query, k, options) => searchSemantic(owner, repo, query, k, { ...options, embedder, snapshot });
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
  options: { signal?: AbortSignal; embedder?: Embedder; budgetMs?: number } = {},
): Promise<void> {
  const { signal, embedder = configuredEmbedder(), budgetMs = INDEX_BUDGET_MS } = options;
  if (!embedder) return;
  try {
    mkdirSync(join(dataDir, 'index'), { recursive: true, mode: 0o700 });
    const stats = await indexSnapshot({
      repositoryPath: snapshot.repositoryPath, head: snapshot.head, base: snapshot.base, policyRef: snapshot.policyRef,
      indexPath: semanticIndexPath(owner, repo), snapshot: snapshotKey(snapshot.head),
      embedder, signal, budgetMs, settingsDefaults: reviewDefaults(owner, repo),
    });
    if (stats.incomplete) console.info(`Semantic index for ${owner}/${repo} is partly built; the next review continues it.`);
  } catch (error) {
    if (signal?.aborted) throw error;
    const code = error instanceof ReviewEngineError ? error.code : 'index_failed';
    console.warn(`Semantic index update failed for ${owner}/${repo} (${code}). The review uses keyword search only.`);
  }
}

/**
 * Semantic search over one snapshot of a repository's index. Returns [] when no provider is configured,
 * the snapshot has not been indexed, or the provider fails.
 */
export async function searchSemantic(
  owner: string,
  repo: string,
  query: string,
  k = 8,
  options: { exclude?: Iterable<string>; signal?: AbortSignal; embedder?: Embedder; snapshot: string },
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
