import { coordinator } from './config.ts';
import { WorkerError } from './github.ts';
import type { Job } from './types.ts';

export async function request<T>(endpoint: string, body: object = {}): Promise<T> {
  if (!coordinator.success) throw new WorkerError('convex_not_configured');
  const { url, token } = coordinator.data;
  const response = await fetch(new URL('/worker/' + endpoint, url), {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new WorkerError(response.status === 409 ? 'job_changed' : 'convex_request_failed', response.status >= 500);
  return await response.json() as T;
}

export async function listJobs(): Promise<Job[]> {
  try {
    const jobs = await request<Job[]>('history');
    if (Array.isArray(jobs)) return jobs;
  } catch (error) {
    if (error instanceof WorkerError && error.code === 'convex_request_failed') throw error;
    throw new WorkerError('convex_request_failed', true);
  }
  throw new WorkerError('convex_request_failed');
}
