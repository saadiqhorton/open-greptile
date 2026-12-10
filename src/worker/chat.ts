import { defaultProvider, getProvider } from './config.ts';
import { fetchRepository } from './github.ts';
import { settingsFor } from './store.ts';
import { keywordIndexPath, semanticRetriever, snapshotKey } from './semantic.ts';
import { answerPullRequestQuestion } from '../review/index.ts';
import type { Job, StoredReview } from './types.ts';

export const TOUR_QUESTION = 'Create a guided code tour for this pull request. Explain the change in a useful reading order, group related edits by exact file path, describe how the files connect, and point out relevant review findings. Use only the supplied diff, findings and source context. If context is truncated, say so. Keep it concise and do not invent files or behavior.';

/**
 * Answers a dashboard PR chat question, or writes the code tour, for a
 * completed review. Source context comes from the same hybrid retriever as
 * review context and reads only the worker-local indexes. Nothing here calls
 * the coordinator.
 */
export async function answerForReview(
  job: Job,
  review: StoredReview,
  ask: { question?: string; history?: Array<{ role: 'user' | 'assistant'; content: string }>; selectedFinding?: number; tour?: boolean },
  signal: AbortSignal,
): Promise<string> {
  const snapshot = await fetchRepository(job, signal);
  const configuredProvider = settingsFor(job.owner, job.repo).provider ?? defaultProvider;
  return answerPullRequestQuestion({
    repositoryPath: snapshot.repositoryPath, base: snapshot.base, head: snapshot.head, policyRef: snapshot.policyRef,
    provider: getProvider(configuredProvider), review,
    question: ask.tour ? TOUR_QUESTION : ask.question ?? '',
    history: ask.history, selectedFinding: ask.selectedFinding,
    indexPath: keywordIndexPath(job.owner, job.repo),
    semantic: semanticRetriever(job.owner, job.repo, snapshotKey(snapshot.head, snapshot.policyRef)),
    searchFrom: ask.tour ? 'diff' : 'question',
    signal,
  });
}
