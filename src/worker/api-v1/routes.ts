import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ApiProblem } from './problem.ts';
import { paginate } from './pagination.ts';
import type { ApiRoute } from './router.ts';

/** A repository the worker can see. `repositoryId` is the GitHub numeric id when the source carries it. */
export type V1Repository = { owner: string; repo: string; repositoryId?: number };

const repositoryQuery = z.object({
  name: z.string().min(1).max(2048).optional(),
  remoteUrl: z.string().min(1).max(2048).optional(),
  pageSize: z.string().optional(),
  cursor: z.string().max(64).optional(),
});
type RepositoryQuery = z.infer<typeof repositoryQuery>;

// github.com/acme/api, optionally with a scheme, `www.` or a `.git` suffix.
// https, bare host, scp-like `git@host:owner/repo` and `ssh://git@host/owner/repo`, as git writes remotes.
const remoteUrlPattern = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

/** The owner and repo a GitHub remote URL names, lowercased; undefined for any other text. */
export function parseRemoteUrl(text: string): { owner: string; repo: string } | undefined {
  const match = remoteUrlPattern.exec(text.trim());
  if (!match) return undefined;
  return { owner: match[1]!.toLowerCase(), repo: match[2]!.toLowerCase() };
}

/** Opaque and stable: the GitHub numeric id where known, else a hash of owner/repo. */
export function repositoryIdFor(entry: V1Repository) {
  if (entry.repositoryId !== undefined) return String(entry.repositoryId);
  return 'r' + createHash('sha256').update(`${entry.owner}/${entry.repo}`.toLowerCase()).digest('hex').slice(0, 32);
}

export function distinctRepositories(entries: V1Repository[]) {
  const seen = new Map<string, V1Repository>();
  for (const entry of entries) {
    const key = `${entry.owner}/${entry.repo}`.toLowerCase();
    if (!seen.has(key)) seen.set(key, entry);
  }
  return [...seen.values()];
}

function view(entry: V1Repository) {
  return {
    id: repositoryIdFor(entry),
    owner: entry.owner,
    name: entry.repo,
    fullName: `${entry.owner}/${entry.repo}`,
    remoteUrl: `https://github.com/${entry.owner}/${entry.repo}`,
  };
}

/** The `/v1` routes. The repository source is the dashboard's own, passed in so this module stays free of worker side effects. */
export function apiV1Routes(deps: { repositories: () => Promise<V1Repository[]> }): ApiRoute[] {
  return [
    {
      method: 'GET',
      path: '/v1/whoami',
      handler: async ({ key }) => {
        const owners = [...new Set(distinctRepositories(await deps.repositories()).map((entry) => entry.owner))];
        return {
          status: 200,
          body: {
            id: key.creator,
            email: null,
            name: key.creator,
            organizations: owners.map((owner) => ({
              id: 'o' + createHash('sha256').update(owner.toLowerCase()).digest('hex').slice(0, 32),
              name: owner,
              role: key.role,
            })),
          },
        };
      },
    },
    {
      method: 'GET',
      path: '/v1/repositories',
      query: repositoryQuery,
      handler: async ({ query }) => {
        const q = query as RepositoryQuery;
        const wanted = q.name?.toLowerCase();
        let remote: { owner: string; repo: string } | undefined;
        if (q.remoteUrl !== undefined) {
          remote = parseRemoteUrl(q.remoteUrl);
          if (!remote) throw new ApiProblem(400, 'bad_request', 'Bad request', 'remoteUrl must look like github.com/owner/repo.');
        }
        const sorted = distinctRepositories(await deps.repositories())
          .filter((entry) => wanted === undefined || entry.repo.toLowerCase() === wanted)
          .filter((entry) => remote === undefined || (entry.owner.toLowerCase() === remote.owner && entry.repo.toLowerCase() === remote.repo))
          .sort((a, b) => a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) || a.owner.toLowerCase().localeCompare(b.owner.toLowerCase()));
        const scope = `repositories?name=${wanted ?? ''}&remoteUrl=${remote ? `${remote.owner}/${remote.repo}` : ''}`;
        const page = paginate(sorted, { pageSize: q.pageSize, cursor: q.cursor, defaultSize: 50, max: 100, scope });
        return { status: 200, body: { items: page.items.map(view), nextCursor: page.nextCursor } };
      },
    },
    {
      method: 'GET',
      path: '/v1/repositories/:id',
      handler: async ({ params }) => {
        const found = distinctRepositories(await deps.repositories()).find((entry) => repositoryIdFor(entry) === params.id);
        if (!found) throw new ApiProblem(404, 'not_found', 'Not found', 'No repository has this id.');
        return { status: 200, body: view(found) };
      },
    },
  ];
}
