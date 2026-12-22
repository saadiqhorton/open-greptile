import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { checkModel, type CheckResult } from './doctor-checks.ts';
import { runDoctor, runFixtureReview, workerHistory } from './doctor-run.ts';
import { compatibleBaseUrl, compatibleBaseUrlHint, defaultModel, githubWebUrl, opencodeBaseUrl, opencodeCredentials, parseProviderName } from './config-schema.ts';
import {
  appEvents, appNamePattern, appPermissions, buildManifest, convertManifestCode, defaultAppName, GithubSetupError, installUrl,
  listInstallations, manifestAction, PendingStates, validOrganization, validWebhookUrl, verifyInstallation,
} from './github-setup.ts';
import {
  ConvexSetupError, deploymentUrlFor, provisionWithTeamToken, pushFunctions, readCredential, setDeploymentEnv, siteUrlFor,
} from './convex-setup.ts';
import { parseBody, respond } from './http-util.ts';
import { forgetInstalledRepositories } from './github.ts';
import { repositoryAccess } from './repo-access.ts';
import { errorDetail, redact } from './redact.ts';
import { EnvOverrideError, secretKeys, type SettingKey, type SettingsStore } from './settings-store.ts';
import { listModels, ModelListError } from './model-list.ts';
import { noticePage, type PageMessage } from './sign-in-page.ts';

/**
 * The dashboard's Setup page API. Every route sits under /api/, so it needs a
 * signed-in session and (for writes) a same-origin request, like the rest of the
 * dashboard API. Secrets are write-only: the status says whether one is set and
 * where it came from, never its value. The two GitHub redirect targets
 * (/setup/github/created and /setup/github/installed) are the only routes outside
 * /api/; see `callback`.
 */

type Env = Record<string, string | undefined>;

export interface SetupContext {
  env: Env;
  settings: SettingsStore;
  demo: boolean;
  /** Reloads the configuration and starts the job loop once everything is configured. */
  onChange: () => void;
  sendPage: (res: ServerResponse, status: number, render: (stylesheet: string | undefined) => string) => Promise<void>;
}

/**
 * Form prefills for this deployment, used only while nothing is configured yet:
 * the owner's current Ollama endpoint and public webhook address.
 */
export const setupPrefill = {
  ollamaUrl: 'http://192.168.1.100:11434',
  ollamaModel: 'deepseek-v4.1-flash:cloud',
  webhookUrl: 'https://open-greptile.dezignerdrugz.com/github/webhook',
};

const modelSchema = z.strictObject({
  provider: z.enum(['ollama', 'openai', 'anthropic', 'openai-compatible', 'opencode']),
  ollamaUrl: z.string().trim().max(500).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  plan: z.enum(['paygo', 'go']).optional(),
  model: z.string().trim().max(200).optional(),
  apiKey: z.string().trim().max(500).optional(),
});
const githubStartSchema = z.strictObject({
  name: z.string().trim().max(34).optional(),
  organization: z.string().trim().max(39).optional(),
  webhookUrl: z.string().trim().max(500).optional(),
});
const detectSchema = z.strictObject({ installationId: z.number().int().positive().optional() });
const convexSchema = z.strictObject({
  credential: z.string().trim().max(2000).optional(),
  deploymentUrl: z.string().trim().max(500).optional(),
});

const stepOf: Record<string, string> = {
  config: 'review', 'github private key': 'github', 'github app': 'github', 'bot login': 'github', 'webhook secret': 'github',
  'convex site': 'convex', 'worker token': 'convex', 'model provider': 'model',
  'data directory': 'worker', 'dashboard port': 'worker', 'dashboard build': 'worker',
};

const modelsSchema = z.strictObject({
  provider: z.enum(['ollama', 'openai', 'anthropic', 'openai-compatible', 'opencode']),
  ollamaUrl: z.string().trim().max(500).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  plan: z.enum(['paygo', 'go']).optional(),
});

/** The settings each step owns, for the "overridden by .env" warnings. */
const stepKeys: Record<'model' | 'github' | 'convex', SettingKey[]> = {
  model: ['MODEL_PROVIDER', 'OLLAMA_URL', 'OLLAMA_MODEL', 'OPENAI_API_KEY', 'OPENAI_MODEL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'OPENAI_COMPATIBLE_BASE_URL', 'OPENAI_COMPATIBLE_MODEL', 'OPENAI_COMPATIBLE_API_KEY', 'OPENCODE_API_KEY', 'OPENCODE_MODEL', 'OPENCODE_PLAN', 'OPENCODE_GO_API_KEY', 'OPENCODE_GO_MODEL'],
  github: ['GITHUB_APP_ID', 'GITHUB_INSTALLATION_ID', 'GITHUB_PRIVATE_KEY_FILE', 'GITHUB_BOT_LOGIN', 'GITHUB_WEBHOOK_SECRET'],
  convex: ['WORKER_TOKEN', 'CONVEX_SITE_URL', 'CONVEX_DEPLOYMENT_URL', 'CONVEX_DEPLOY_KEY'],
};

class SetupInputError extends Error {}

export function createSetup(ctx: SetupContext) {
  const { env, settings } = ctx;
  const manifestStates = new PendingStates<{ name: string; webhookUrl: string }>();
  // Before Zen and Go had separate keys, a Go key was saved as OPENCODE_API_KEY with OPENCODE_PLAN=go.
  // Move such a key and model into the Go slots once, so they keep working and show under Go.
  if (!settings.error && env.OPENCODE_PLAN === 'go' && settings.source('OPENCODE_API_KEY') === 'setup'
    && !env.OPENCODE_GO_API_KEY && settings.source('OPENCODE_GO_API_KEY') !== 'env') {
    const moved: Partial<Record<SettingKey, string | null>> = { OPENCODE_GO_API_KEY: env.OPENCODE_API_KEY!, OPENCODE_API_KEY: null };
    if (settings.source('OPENCODE_MODEL') === 'setup' && settings.source('OPENCODE_GO_MODEL') !== 'env') {
      moved.OPENCODE_GO_MODEL = env.OPENCODE_MODEL!;
      moved.OPENCODE_MODEL = null;
    }
    settings.save(moved);
    console.info('Moved the saved OpenCode Go key into its own Go setting.');
  }
  const installStates = new PendingStates<true>();

  const field = (key: SettingKey) => ({
    source: settings.source(key) ?? null,
    ...(secretKeys.has(key) ? { set: Boolean(settings.value(key)) } : { value: settings.value(key) ?? null }),
  });

  function status() {
    let provider: string | null = null;
    try {
      provider = parseProviderName(env.MODEL_PROVIDER);
    } catch {
      provider = null;
    }
    return {
      demo: ctx.demo,
      settingsError: settings.error ?? null,
      prefill: setupPrefill,
      // Variable names only, never values: which settings .env sets, so the page can say why a field is locked.
      envOverrides: Object.fromEntries(Object.entries(stepKeys).map(([step, keys]) => [step, keys.filter((key) => settings.source(key) === 'env')])),
      model: {
        provider: { value: env.MODEL_PROVIDER ? provider : null, source: settings.source('MODEL_PROVIDER') ?? null },
        effectiveModel: provider ? defaultModel(provider as Parameters<typeof defaultModel>[0], env) : null,
        ollamaUrl: field('OLLAMA_URL'), ollamaModel: field('OLLAMA_MODEL'),
        openaiModel: field('OPENAI_MODEL'), openaiKey: field('OPENAI_API_KEY'),
        anthropicModel: field('ANTHROPIC_MODEL'), anthropicKey: field('ANTHROPIC_API_KEY'),
        compatibleUrl: field('OPENAI_COMPATIBLE_BASE_URL'), compatibleModel: field('OPENAI_COMPATIBLE_MODEL'), compatibleKey: field('OPENAI_COMPATIBLE_API_KEY'),
        opencodeKey: field('OPENCODE_API_KEY'), opencodeModel: field('OPENCODE_MODEL'), opencodePlan: field('OPENCODE_PLAN'),
        opencodeGoKey: field('OPENCODE_GO_API_KEY'), opencodeGoModel: field('OPENCODE_GO_MODEL'),
        // Where OpenCode requests go (not a secret), so the page can warn about a key over plain http.
        opencodeBaseUrls: { paygo: opencodeBaseUrl(env, 'paygo'), go: opencodeBaseUrl(env, 'go') },
      },
      github: {
        appId: field('GITHUB_APP_ID'), slug: field('GITHUB_APP_SLUG'), appUrl: field('GITHUB_APP_URL'), owner: field('GITHUB_APP_OWNER'),
        installationId: field('GITHUB_INSTALLATION_ID'), botLogin: field('GITHUB_BOT_LOGIN'),
        webhookSecret: field('GITHUB_WEBHOOK_SECRET'),
        // The key file is never shown or served, only whether it is there.
        privateKey: { set: settings.hasPrivateKeyFile(), source: settings.source('GITHUB_PRIVATE_KEY_FILE') ?? null },
        permissions: appPermissions, events: appEvents,
      },
      workerToken: field('WORKER_TOKEN'),
      convex: { siteUrl: field('CONVEX_SITE_URL'), deploymentUrl: field('CONVEX_DEPLOYMENT_URL'), deployKey: field('CONVEX_DEPLOY_KEY') },
    };
  }

  function save(changes: Partial<Record<SettingKey, string | null>>) {
    settings.save(changes);
    ctx.onChange();
  }

  function ensureWorkerToken() {
    if (env.WORKER_TOKEN) return false;
    save({ WORKER_TOKEN: randomBytes(32).toString('hex') });
    return true;
  }

  /** Syncs the deployment settings, then verifies that the worker route accepts them. */
  async function syncConvex(push: 'always' | 'if-missing' | 'never') {
    const deployKey = env.CONVEX_DEPLOY_KEY;
    const deploymentUrl = env.CONVEX_DEPLOYMENT_URL;
    const siteUrl = env.CONVEX_SITE_URL;
    if (!deployKey || !deploymentUrl || !siteUrl) throw new ConvexSetupError('Convex is not connected yet. Paste a Convex key first.');
    const steps: string[] = [];
    const deploy = async () => {
      const pushed = await pushFunctions(env, deployKey);
      steps.push(pushed.status === 'pushed' ? 'Pushed the worker functions to Convex.' : `Did not push functions: ${pushed.reason}`);
      return pushed.status === 'pushed';
    };
    if (push === 'always') await deploy();
    const token = env.WORKER_TOKEN!;
    const values: Record<string, string> = { WORKER_TOKEN: token };
    if (env.GITHUB_INSTALLATION_ID) values.GITHUB_INSTALLATION_ID = env.GITHUB_INSTALLATION_ID;
    await setDeploymentEnv(deploymentUrl, deployKey, values);
    steps.push(`Set ${Object.keys(values).join(' and ')} on Convex.`);
    const probe = () => workerHistory(siteUrl, token).catch((error: unknown) => ({ status: 0, body: errorDetail(error) }));
    let history = await probe();
    if (history.status === 404 && push === 'if-missing' && await deploy()) history = await probe();
    const ok = history.status === 200;
    steps.push(ok
      ? 'Convex accepts this worker\'s token.'
      : history.status === 401
        ? 'Convex does not accept the token yet. Wait a few seconds and try again.'
        : history.status === 404
          ? 'Convex returned HTTP 404 for the worker route. Check the deployment address and any deployment message above.'
          : `Convex did not answer the worker check (${history.status || 'no connection'}).`);
    return { ok, steps, missingInstallation: !env.GITHUB_INSTALLATION_ID };
  }

  async function bestEffortConvexSync() {
    if (!env.CONVEX_DEPLOY_KEY || !env.WORKER_TOKEN) return;
    try {
      await syncConvex('never');
    } catch (error) {
      console.warn(`Could not update Convex after the GitHub installation: ${redact(errorDetail(error), env)}`);
    }
  }

  function privateKey() {
    const path = env.GITHUB_PRIVATE_KEY_FILE;
    if (!env.GITHUB_APP_ID || !path) throw new GithubSetupError('Set up GitHub first: there is no App yet.');
    return readFileSync(path, 'utf8');
  }

  async function saveInstallation(installationId: number) {
    const installation = await verifyInstallation(env, env.GITHUB_APP_ID!, privateKey(), installationId);
    if (!installation) throw new GithubSetupError(`Installation ${installationId} does not belong to this App.`);
    save({ GITHUB_INSTALLATION_ID: String(installation.id) });
    await bestEffortConvexSync();
    return installation;
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    if (!path.startsWith('/api/setup')) return false;
    const method = req.method;
    try {
      if (method === 'GET' && path === '/api/setup') return respond(res, 200, status()), true;
      if (ctx.demo) return respond(res, 409, { error: 'setup_demo', message: 'Setup is off in demo mode: the demo uses fixtures, not a real GitHub or Convex.' }), true;
      if (settings.error) return respond(res, 409, { error: 'setup_settings_damaged', message: settings.error }), true;

      if (method === 'PUT' && path === '/api/setup/model') {
        const body = await parseBody(req, modelSchema);
        const changes: Partial<Record<SettingKey, string | null>> = { MODEL_PROVIDER: body.provider };
        let hint: string | undefined;
        if (body.provider === 'ollama') {
          const base = body.ollamaUrl || setupPrefill.ollamaUrl;
          if (!/^https?:\/\/[^\s/]+/.test(base)) throw new SetupInputError('The Ollama address must start with http:// or https://, like http://192.168.1.100:11434.');
          changes.OLLAMA_URL = base.replace(/\/+$/, '');
          changes.OLLAMA_MODEL = body.model || setupPrefill.ollamaModel;
        } else if (body.provider === 'opencode') {
          // Zen and Go each keep their own key and model, so switching plans loses neither.
          const plan = body.plan ?? (env.OPENCODE_PLAN === 'go' ? 'go' : 'paygo');
          const keyName = plan === 'go' ? 'OPENCODE_GO_API_KEY' : 'OPENCODE_API_KEY';
          const modelName = plan === 'go' ? 'OPENCODE_GO_MODEL' : 'OPENCODE_MODEL';
          const current = opencodeCredentials(env, plan);
          if (body.apiKey) changes[keyName] = body.apiKey;
          else if (!current.key) throw new SetupInputError(`Paste your OpenCode ${plan === 'go' ? 'Go' : 'Zen'} API key (OpenCode Console → API keys → Create API key).`);
          if (!body.model && !current.model) throw new SetupInputError('Choose or type the OpenCode model, for example deepseek-v4.1-flash.');
          if (body.model) changes[modelName] = body.model;
          changes.OPENCODE_PLAN = plan;
        } else if (body.provider === 'openai-compatible') {
          // Its own settings group: it never touches the OpenAI or Ollama values.
          const base = compatibleBaseUrl(body.baseUrl || env.OPENAI_COMPATIBLE_BASE_URL);
          if (!base) throw new SetupInputError('Enter the server\'s base URL, starting with http:// or https://, for example http://192.168.1.50:1234/v1.');
          if (!body.model && !env.OPENAI_COMPATIBLE_MODEL) throw new SetupInputError('Choose or type the model the server should run.');
          changes.OPENAI_COMPATIBLE_BASE_URL = base;
          if (body.model) changes.OPENAI_COMPATIBLE_MODEL = body.model;
          if (body.apiKey) changes.OPENAI_COMPATIBLE_API_KEY = body.apiKey;
          hint = compatibleBaseUrlHint(base);
        } else {
          const keyName = body.provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
          const modelName = body.provider === 'openai' ? 'OPENAI_MODEL' : 'ANTHROPIC_MODEL';
          if (body.apiKey) changes[keyName] = body.apiKey;
          else if (!env[keyName]) throw new SetupInputError(`Paste the ${body.provider === 'openai' ? 'OpenAI' : 'Anthropic'} API key.`);
          if (!body.model && body.provider === 'anthropic' && !env.ANTHROPIC_MODEL) throw new SetupInputError('Name the Anthropic model, for example claude-sonnet-4-5.');
          if (body.model) changes[modelName] = body.model;
        }
        // A value .env already sets is left to .env when the form sends it unchanged (the field is shown locked);
        // only an attempt to change it is refused.
        for (const key of Object.keys(changes) as SettingKey[]) {
          if (settings.source(key) !== 'env') continue;
          const wanted = changes[key];
          const current = env[key];
          const same = key === 'OLLAMA_URL' || key === 'OPENAI_COMPATIBLE_BASE_URL' ? wanted?.replace(/\/+$/, '') === current?.replace(/\/+$/, '') : wanted === current;
          if (!same) throw new EnvOverrideError(key);
          delete changes[key];
        }
        save(changes);
        return respond(res, 200, { ...status(), ...(hint ? { hint } : {}) }), true;
      }
      if (method === 'POST' && path === '/api/setup/models') {
        // The worker fetches the list: the browser may not reach a LAN Ollama, and never sees an API key.
        const body = await parseBody(req, modelsSchema);
        try {
          const models = await listModels(body.provider, env, {
            ...(body.provider === 'ollama' ? { ollamaUrl: body.ollamaUrl } : {}),
            ...(body.provider === 'openai-compatible' ? { baseUrl: body.baseUrl } : {}),
            ...(body.provider === 'opencode' && body.plan ? { plan: body.plan } : {}),
          });
          return respond(res, 200, { models }), true;
        } catch (error) {
          if (error instanceof ModelListError) return respond(res, 502, { error: 'model_list_failed', message: redact(error.message, env) }), true;
          throw error;
        }
      }
      if (method === 'POST' && path === '/api/setup/model/test') {
        await parseBody(req, z.strictObject({}));
        let provider;
        try {
          provider = parseProviderName(env.MODEL_PROVIDER);
        } catch {
          throw new SetupInputError('Choose a model provider and save it first.');
        }
        const result = await checkModel({
          provider, model: defaultModel(provider, env), timeoutMs: 90_000,
          run: (signal) => runFixtureReview(env, provider, signal, 90_000),
        });
        return respond(res, 200, { result: clean(result) }), true;
      }

      if (method === 'POST' && path === '/api/setup/github/start') {
        const body = await parseBody(req, githubStartSchema);
        for (const key of ['GITHUB_APP_ID', 'GITHUB_PRIVATE_KEY_FILE', 'GITHUB_WEBHOOK_SECRET'] as const) {
          if (settings.source(key) === 'env') throw new EnvOverrideError(key);
        }
        const name = body.name || defaultAppName();
        if (!appNamePattern.test(name)) throw new SetupInputError('The App name can use letters, digits, spaces, dots, dashes and underscores, up to 34 characters.');
        if (body.organization && !validOrganization(body.organization)) throw new SetupInputError('That is not a GitHub organization name.');
        const webhookUrl = body.webhookUrl || setupPrefill.webhookUrl;
        if (!validWebhookUrl(webhookUrl)) throw new SetupInputError('The webhook address must be https:// and end in /github/webhook, for example https://open-greptile.example.com/github/webhook.');
        const state = manifestStates.create({ name, webhookUrl });
        const manifest = buildManifest({ name, dashboardOrigin: url.origin, webhookUrl });
        return respond(res, 200, { action: manifestAction(env, state, body.organization || undefined), manifest: JSON.stringify(manifest) }), true;
      }
      if (method === 'POST' && path === '/api/setup/github/install') {
        await parseBody(req, z.strictObject({}));
        const slug = env.GITHUB_APP_SLUG;
        if (!slug) throw new SetupInputError('Create the GitHub App first.');
        return respond(res, 200, { url: installUrl(env, slug, installStates.create(true)) }), true;
      }
      if (method === 'POST' && path === '/api/setup/github/repositories') {
        // Fetched with a fresh installation token that never leaves the worker. Asking also
        // drops the dashboard's cached list, so a change made on GitHub shows at once.
        await parseBody(req, z.strictObject({}));
        const installationId = Number(env.GITHUB_INSTALLATION_ID);
        if (!env.GITHUB_APP_ID || !Number.isSafeInteger(installationId) || installationId <= 0) throw new SetupInputError('Install the GitHub App first; then its repositories show here.');
        const access = await repositoryAccess(env, env.GITHUB_APP_ID, privateKey(), installationId);
        forgetInstalledRepositories();
        return respond(res, 200, access), true;
      }
      if (method === 'POST' && path === '/api/setup/github/detect') {
        const body = await parseBody(req, detectSchema);
        if (settings.source('GITHUB_INSTALLATION_ID') === 'env') throw new EnvOverrideError('GITHUB_INSTALLATION_ID');
        if (body.installationId) {
          const installation = await saveInstallation(body.installationId);
          return respond(res, 200, { saved: installation, installations: [installation], status: status() }), true;
        }
        const installations = await listInstallations(env, env.GITHUB_APP_ID ?? '', privateKey());
        if (installations.length === 1) {
          const installation = await saveInstallation(installations[0].id);
          return respond(res, 200, { saved: installation, installations, status: status() }), true;
        }
        return respond(res, 200, { installations, status: status() }), true;
      }

      if (method === 'POST' && path === '/api/setup/worker-token') {
        await parseBody(req, z.strictObject({}));
        const token = randomBytes(32).toString('hex');
        save({ WORKER_TOKEN: token });
        // Shown once, for setting it on Convex by hand; never returned again.
        return respond(res, 200, { token, status: status() }), true;
      }

      if (method === 'POST' && path === '/api/setup/convex') {
        const body = await parseBody(req, convexSchema);
        const steps: string[] = [];
        if (body.credential) {
          for (const key of ['CONVEX_SITE_URL', 'CONVEX_DEPLOY_KEY'] as const) {
            if (settings.source(key) === 'env') throw new EnvOverrideError(key);
          }
          const credential = readCredential(body.credential);
          let deployKey: string;
          let deploymentUrl: string;
          if (credential.kind === 'team-token') {
            const provisioned = await provisionWithTeamToken(env, credential.token);
            steps.push(`Using Convex deployment ${provisioned.deploymentName} and a new deploy key for this worker.`);
            deployKey = provisioned.deployKey;
            deploymentUrl = body.deploymentUrl || provisioned.deploymentUrl;
          } else {
            deployKey = credential.deployKey;
            deploymentUrl = body.deploymentUrl || deploymentUrlFor(credential.deploymentName);
            steps.push(`Using Convex deployment ${credential.deploymentName}.`);
          }
          if (!/^https?:\/\/[^\s/]+$/.test(deploymentUrl.replace(/\/+$/, ''))) throw new SetupInputError('The Convex deployment address must look like https://happy-animal-123.convex.cloud.');
          // The team token is used once and not kept; the deploy key is stored 0600.
          save({ CONVEX_DEPLOY_KEY: deployKey, CONVEX_DEPLOYMENT_URL: deploymentUrl.replace(/\/+$/, ''), CONVEX_SITE_URL: siteUrlFor(deploymentUrl) });
        }
        if (ensureWorkerToken()) steps.push('Generated a worker token.');
        const push = body.credential ? 'always' : settings.source('CONVEX_DEPLOY_KEY') === 'setup' ? 'if-missing' : 'never';
        const synced = await syncConvex(push);
        return respond(res, 200, { ok: synced.ok, steps: [...steps, ...synced.steps], missingInstallation: synced.missingInstallation, status: status() }), true;
      }

      if (method === 'POST' && path === '/api/setup/ready') {
        await parseBody(req, z.strictObject({}));
        const results = await runDoctor({ env, inWorker: true, modelTimeoutMs: 90_000 });
        return respond(res, 200, { ready: results.every((result) => result.ok), results: results.map((result) => ({ ...clean(result), step: stepOf[result.name] ?? 'review' })) }), true;
      }
      respond(res, 404, { error: 'route_not_found' });
      return true;
    } catch (error) {
      if (error instanceof EnvOverrideError) return respond(res, 409, { error: 'env_override', message: error.message }), true;
      if (error instanceof SetupInputError) return respond(res, 400, { error: 'invalid_setup', message: error.message }), true;
      if (error instanceof GithubSetupError || error instanceof ConvexSetupError) return respond(res, 502, { error: 'setup_failed', message: redact(error.message, env) }), true;
      throw error;
    }
  }

  function clean(result: CheckResult) {
    return { name: result.name, ok: result.ok, detail: redact(result.detail, env), ...(result.fix ? { fix: redact(result.fix, env) } : {}) };
  }

  const back = '/?page=setup';
  const notice = (res: ServerResponse, status: number, heading: string, message: PageMessage) =>
    ctx.sendPage(res, status, (stylesheet) => noticePage({ stylesheet, heading, message, next: back }));

  /**
   * GitHub's redirects. They arrive as cross-site navigations, which do not carry
   * the SameSite=Strict session cookie, so they are authorised differently:
   * "created" needs the single-use state this dashboard issued to a signed-in
   * owner; "installed" is checked against GitHub with the App's own JWT, which
   * only ever lists this App's installations.
   */
  async function callback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== '/setup/github/created' && url.pathname !== '/setup/github/installed') return false;
    if (req.method !== 'GET') return respond(res, 405, { error: 'method_not_allowed' }), true;
    if (ctx.demo) return respond(res, 404, { error: 'route_not_found' }), true;
    try {
      if (url.pathname === '/setup/github/created') {
        const flow = manifestStates.take(url.searchParams.get('state'));
        if (!flow) {
          await notice(res, 400, 'This GitHub link has expired', { tone: 'error', text: 'Start again from Set up GitHub on the Setup page. A link works once, within an hour.' });
          return true;
        }
        const app = await convertManifestCode(env, url.searchParams.get('code') ?? '');
        settings.savePrivateKey(app.pem);
        const changes: Partial<Record<SettingKey, string | null>> = {
          GITHUB_APP_ID: String(app.id), GITHUB_APP_SLUG: app.slug, GITHUB_BOT_LOGIN: `${app.slug}[bot]`, GITHUB_WEBHOOK_SECRET: app.webhookSecret,
          GITHUB_APP_URL: app.htmlUrl ?? `${githubWebUrl(env)}/apps/${app.slug}`, GITHUB_APP_OWNER: app.owner ?? null,
          // A new App has new installations.
          GITHUB_INSTALLATION_ID: null,
        };
        // .env wins: a variable it sets is left to it rather than failing the whole save.
        for (const key of Object.keys(changes) as SettingKey[]) if (settings.source(key) === 'env') delete changes[key];
        save(changes);
        console.info(`GitHub App ${app.slug} (id ${app.id}) created from the Setup page; its key and webhook secret are stored in ${settings.dataDir}.`);
        await notice(res, 200, 'GitHub App created', { tone: 'success', text: `${app.slug} is ready. Next, install it on your repositories.` });
        return true;
      }
      const installationId = Number(url.searchParams.get('installation_id'));
      // A state we issued is consumed; the installation itself is proved by GitHub below.
      installStates.take(url.searchParams.get('state'));
      if (!Number.isSafeInteger(installationId) || installationId <= 0) {
        await notice(res, 400, 'GitHub did not send an installation', { tone: 'error', text: 'Use Detect installation on the Setup page.' });
        return true;
      }
      if (settings.source('GITHUB_INSTALLATION_ID') === 'env') {
        await notice(res, 409, 'Installation not saved', { tone: 'error', text: 'GITHUB_INSTALLATION_ID is set in .env, which overrides the Setup page.' });
        return true;
      }
      const installation = await saveInstallation(installationId);
      console.info(`GitHub App installation ${installation.id} (${installation.account}) saved from the Setup page.`);
      await notice(res, 200, 'GitHub App installed', { tone: 'success', text: `Installed on ${installation.account}.` });
      return true;
    } catch (error) {
      const text = error instanceof GithubSetupError || error instanceof EnvOverrideError ? error.message : `Setup could not finish: ${errorDetail(error)}`;
      console.warn(`GitHub setup callback failed: ${redact(text, env)}`);
      await notice(res, 502, 'GitHub setup did not finish', { tone: 'error', text: redact(text, env) });
      return true;
    }
  }

  return { api, callback };
}
