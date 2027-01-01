/**
 * The doctor's check sequence, shared by `npm run doctor` and the dashboard's
 * Setup page ("Ready" step), so the two always agree.
 *
 * It checks the real path, in order: the configuration, the GitHub App (a real
 * JWT and installation token), the bot login, the webhook secret, the Convex
 * deployment and its worker token, the model provider (a real review of a tiny
 * fixture), and the worker's own filesystem, port and build. Every result names
 * the exact thing to fix, and nothing in a result is a secret.
 */
import { createPrivateKey, createSign } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import {
  checkBotLogin, checkConfiguration, checkConvex, checkDashboardBuild, checkDataDir, checkGithubApp, checkModel,
  checkPort, checkPrivateKey, checkReviewsStarting, fixtureInput, checkWebhookSecret, type CheckResult, type ReviewStartFacts,
} from './doctor-checks.ts';
import {
  coordinatorConfig, defaultModel, githubApiUrl, githubConfig, parseProviderName, providerFromEnv, providerNames, type GithubConfig, type ProviderId,
} from './config-schema.ts';
import { modelReview } from '../review/providers.ts';
import { ReviewEngineError } from '../review/types.ts';

export interface DoctorOptions {
  env: Record<string, string | undefined>;
  /** Called as each check completes, so a slow model check does not hide the rest. */
  report?: (result: CheckResult) => void;
  modelTimeoutMs?: number;
  /**
   * Run from inside the worker (the Setup page): the dashboard port is this very
   * process, so it is reported as serving instead of probed.
   */
  inWorker?: boolean;
  /** Skip the real model review (the Setup page runs it from the model step instead). */
  skipModel?: boolean;
  /** The repository and pull request whose reviews are not starting (TRIG-31); without it that check is not run. */
  reviewStart?: ReviewStartFacts;
}

const quiet = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

export async function runDoctor(options: DoctorOptions): Promise<CheckResult[]> {
  const { env } = options;
  const results: CheckResult[] = [];
  const modelTimeoutMs = options.modelTimeoutMs ?? 180_000;
  const report = (result: CheckResult) => {
    results.push(result);
    options.report?.(result);
    return result;
  };
  const skipped = (name: string, detail: string, fix?: string) => report({ name, ok: false, detail: `not checked: ${detail}`, fix });

  // 1. Configuration, including every variable the chosen provider actually needs.
  report(checkConfiguration(env));
  const providerName = providerNameOrUndefined(env);
  const githubSettings = githubConfig(env);
  const coordinatorSettings = coordinatorConfig(env);

  // 2. The private key: it exists, is the right shape, and this user can use it.
  report(checkPrivateKey(env.GITHUB_PRIVATE_KEY_FILE, {
    fileSystem: {
      readFile: (path) => readFileSync(path, 'utf8'),
      stat: (path) => statSync(path),
      currentUid: () => process.getuid?.() ?? 0,
    },
    verifyKey,
  }));

  // 3. The App end to end, then 4. the bot login it implies.
  let appSlug: string | undefined;
  if (!githubSettings.success) {
    skipped(
      'github app',
      'GITHUB_APP_ID, GITHUB_INSTALLATION_ID and GITHUB_PRIVATE_KEY_FILE must parse first',
      'Set up GitHub on the Setup page (or fill them in .env); the config check above names what is missing.',
    );
  } else {
    let probe: ReturnType<typeof appProbe> | undefined;
    try {
      probe = appProbe(githubSettings.data, githubApiUrl(env));
    } catch (error) {
      skipped('github app', `the private key could not be read (${error instanceof Error ? error.message : String(error)})`, 'Fix the key check above first.');
    }
    if (probe) {
      const app = await checkGithubApp(probe);
      appSlug = app.facts.slug;
      report(app.result);
    }
  }
  report(checkBotLogin(env.GITHUB_BOT_LOGIN, appSlug));

  // 5. The webhook secret, then the Convex deployment and the shared worker token.
  report(checkWebhookSecret(env));
  if (!coordinatorSettings.success) {
    skipped('convex site', 'CONVEX_SITE_URL and WORKER_TOKEN must parse first', 'Set up Convex on the Setup page, or set both in .env; WORKER_TOKEN needs at least 32 characters.');
    skipped('worker token', 'CONVEX_SITE_URL and WORKER_TOKEN must parse first', 'Set up Convex on the Setup page, or set the same WORKER_TOKEN in .env and with `npx convex env set`.');
  } else {
    const convex = await checkConvex({
      url: coordinatorSettings.data.url,
      token: coordinatorSettings.data.token,
      history: () => workerHistory(coordinatorSettings.data.url, coordinatorSettings.data.token),
    });
    report(convex.reachable);
    report(convex.token);
  }

  // 6. The provider a review will actually use, against a tiny fixture diff.
  if (options.skipModel) {
    // The Setup page tests the model from its own step.
  } else if (providerName) {
    report(await checkModel({
      provider: providerName,
      model: defaultModel(providerName, env),
      timeoutMs: modelTimeoutMs,
      run: (signal) => runFixtureReview(env, providerName, signal, modelTimeoutMs),
    }));
  } else {
    skipped('model provider', 'MODEL_PROVIDER must name a provider', `Choose a provider on the Setup page, or set MODEL_PROVIDER to one of: ${providerNames.join(', ')}.`);
  }

  // 7. The worker's own filesystem, port and build.
  report(checkDataDir({
    dir: resolve(env.DATA_DIR ?? '.data'),
    createExclusive: (path, content) => writeFileSync(path, content, { mode: 0o600, flag: 'wx' }),
    remove: (path) => rmSync(path, { force: true }),
  }));
  const dashboardHost = env.DASHBOARD_HOST ?? '127.0.0.1';
  const dashboardPort = Number(env.DASHBOARD_PORT ?? 4311);
  if (options.inWorker) {
    report({ name: 'dashboard port', ok: true, detail: `this worker is serving the dashboard on ${dashboardHost}:${dashboardPort}` });
  } else {
    report(await checkPort({
      host: dashboardHost,
      port: dashboardPort,
      listen: () => bindOnce(dashboardHost, dashboardPort),
      close: async () => undefined,
    }));
  }
  report(checkDashboardBuild(existsSync));
  if (options.reviewStart) report(checkReviewsStarting(options.reviewStart));
  return results;
}

function providerNameOrUndefined(env: Record<string, string | undefined>): ProviderId | undefined {
  try {
    return parseProviderName(env.MODEL_PROVIDER);
  } catch {
    return undefined;
  }
}

/** Binds the dashboard port and releases it again. */
async function bindOnce(host: string, port: number) {
  const server = createServer();
  try {
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(port, host, () => done());
    });
  } finally {
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
  }
}

/** Signs with the PEM to prove it is a usable RSA key, not just the right shape. */
function verifyKey(pem: string): string | undefined {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa') return `the key is ${key.asymmetricKeyType ?? 'unknown'}, not RSA`;
    createSign('RSA-SHA256').update('open-greptile-doctor').sign(key);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The App's own API surface, exercised with a JWT and then with its installation token. */
function appProbe(settings: GithubConfig, baseUrl: string) {
  const privateKey = readFileSync(settings.privateKeyFile, 'utf8');
  const appClient = new Octokit({ baseUrl, authStrategy: createAppAuth, auth: { appId: settings.appId, privateKey }, log: quiet });
  const installationId = settings.installationId;
  let token: string | undefined;
  const installationToken = async () => {
    if (token) return token;
    const { data } = await appClient.rest.apps.createInstallationAccessToken({ installation_id: installationId });
    if (!data.token) throw new Error('the installation token response had no token');
    token = data.token;
    return token;
  };
  return {
    async app() {
      const { data } = await appClient.rest.apps.getAuthenticated();
      if (!data?.slug) throw new Error('GET /app returned no slug');
      return { slug: data.slug };
    },
    async installation() {
      const { data } = await appClient.rest.apps.getInstallation({ installation_id: installationId });
      const account = (data.account as { login?: string } | null)?.login;
      if (!account) throw new Error('the installation has no account');
      return { account, login: account };
    },
    installationToken,
    async repositoryCount() {
      const installationClient = new Octokit({ baseUrl, auth: await installationToken(), log: quiet });
      const { data } = await installationClient.rest.apps.listReposAccessibleToInstallation({ per_page: 1 });
      return data.total_count;
    },
  };
}

/** The worker's own history route: the first thing a misconfigured worker fails on. */
export async function workerHistory(url: string, token: string) {
  const response = await fetch(new URL('/worker/history', url), {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(10_000),
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    // A 200 HTML page or malformed JSON is not evidence of a worker route.
  }
  return { status: response.status, body };
}

/** A real review call through the provider the worker would use. */
export async function runFixtureReview(env: Record<string, string | undefined>, name: ProviderId, signal: AbortSignal, timeoutMs: number) {
  const provider = providerFromEnv(name, env);
  if (!provider) {
    throw new ReviewEngineError('provider_credentials', `${name} is not configured: its API key or model variable is missing`);
  }
  try {
    const response = await modelReview(provider, fixtureInput(), signal, { timeoutMs });
    return { findings: response.findings.length };
  } catch (error) {
    if (signal.aborted) {
      throw new ReviewEngineError('provider_unavailable', `the model did not answer within ${Math.round(timeoutMs / 1000)} s`);
    }
    throw error;
  }
}
