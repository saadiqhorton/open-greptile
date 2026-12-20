import { githubApiUrl, githubWebUrl } from './config-schema.ts';
import { appJwt, GithubSetupError } from './github-setup.ts';

/**
 * Which repositories the App's installation can reach, for the Setup page.
 *
 * - GET /app/installations/{id} (App JWT): the account it is installed on, its type
 *   (User or Organization), repository_selection (all or selected) and html_url, the
 *   installation's own settings page on GitHub.
 * - POST /app/installations/{id}/access_tokens (App JWT): a fresh installation token,
 *   used only inside this module and never returned.
 * - GET /installation/repositories?per_page=100&page=N (installation token): the
 *   repositories, paginated, with total_count.
 */

type Env = Record<string, string | undefined>;

export interface AccessibleRepository {
  id: number;
  fullName: string;
  private: boolean;
  url: string;
}

export interface RepositoryAccess {
  account: string;
  accountType: 'User' | 'Organization';
  selection: 'all' | 'selected';
  total: number;
  repositories: AccessibleRepository[];
  /** GitHub's page for this installation: the one place to change which repositories it reaches. */
  manageUrl: string;
}

const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'open-greptile-setup' };
const perPage = 100;
const maxPages = 50;

async function githubJson(response: Response, what: string) {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message = (body as { message?: string } | undefined)?.message;
    if (response.status === 401) throw new GithubSetupError(`GitHub rejected the App's credentials for ${what} (HTTP 401). Check that the App's private key is current.`);
    if (response.status === 404) throw new GithubSetupError(`GitHub could not find ${what} (HTTP 404). The App may have been uninstalled; install it again from this step.`);
    throw new GithubSetupError(`GitHub answered ${response.status} to ${what}${message ? `: ${message}` : ''}.`);
  }
  return body;
}

/** One page of GET /installation/repositories. */
export function parseRepositoryPage(body: unknown) {
  const page = body as { total_count?: unknown; repository_selection?: unknown; repositories?: unknown } | null;
  if (!page || typeof page.total_count !== 'number' || !Array.isArray(page.repositories)) {
    throw new GithubSetupError('GitHub answered the repository list in a shape this worker does not recognise.');
  }
  const repositories = page.repositories.flatMap((item): AccessibleRepository[] => {
    const repo = item as { id?: unknown; full_name?: unknown; private?: unknown; html_url?: unknown };
    if (typeof repo?.id !== 'number' || typeof repo.full_name !== 'string') return [];
    return [{ id: repo.id, fullName: repo.full_name, private: repo.private === true, url: typeof repo.html_url === 'string' ? repo.html_url : '' }];
  });
  const selection: 'all' | 'selected' | undefined = page.repository_selection === 'all' || page.repository_selection === 'selected' ? page.repository_selection : undefined;
  return { total: page.total_count, selection, repositories };
}

/** Where to change repository access: the installation's html_url, or the documented settings path. */
export function manageUrlFor(env: Env, installationId: number, account: string, accountType: 'User' | 'Organization', htmlUrl?: string) {
  if (htmlUrl && /^https:\/\//.test(htmlUrl)) return htmlUrl;
  const web = githubWebUrl(env);
  return accountType === 'Organization'
    ? `${web}/organizations/${encodeURIComponent(account)}/settings/installations/${installationId}`
    : `${web}/settings/installations/${installationId}`;
}

export async function repositoryAccess(env: Env, appId: string | number, pem: string, installationId: number): Promise<RepositoryAccess> {
  const api = githubApiUrl(env);
  const appHeaders = { ...headers, authorization: `Bearer ${appJwt(appId, pem)}` };
  const installation = await githubJson(
    await fetch(`${api}/app/installations/${installationId}`, { headers: appHeaders, signal: AbortSignal.timeout(20_000) }),
    `installation ${installationId}`,
  ) as { account?: { login?: unknown; type?: unknown }; repository_selection?: unknown; html_url?: unknown };
  const account = typeof installation.account?.login === 'string' ? installation.account.login : '';
  const accountType = installation.account?.type === 'Organization' ? 'Organization' : 'User';
  const tokenBody = await githubJson(
    await fetch(`${api}/app/installations/${installationId}/access_tokens`, { method: 'POST', headers: appHeaders, signal: AbortSignal.timeout(20_000) }),
    'an installation token',
  ) as { token?: unknown };
  if (typeof tokenBody.token !== 'string') throw new GithubSetupError('GitHub did not return an installation token.');
  const tokenHeaders = { ...headers, authorization: `Bearer ${tokenBody.token}` };

  const repositories: AccessibleRepository[] = [];
  let total = 0;
  let selection = installation.repository_selection === 'selected' ? 'selected' as const : 'all' as const;
  for (let pageNumber = 1; pageNumber <= maxPages; pageNumber++) {
    const page = parseRepositoryPage(await githubJson(
      await fetch(`${api}/installation/repositories?per_page=${perPage}&page=${pageNumber}`, { headers: tokenHeaders, signal: AbortSignal.timeout(20_000) }),
      'the repository list',
    ));
    total = page.total;
    if (page.selection) selection = page.selection;
    repositories.push(...page.repositories);
    if (page.repositories.length < perPage || repositories.length >= total) break;
  }
  repositories.sort((a, b) => a.fullName.localeCompare(b.fullName));
  return {
    account, accountType, selection, total, repositories,
    manageUrl: manageUrlFor(env, installationId, account, accountType, typeof installation.html_url === 'string' ? installation.html_url : undefined),
  };
}
