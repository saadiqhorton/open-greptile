import { useCallback, useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { errorMessage, setupRequest } from "../api";
import type { ModelOption, RepositoryAccess, SetupCheck, SetupField, SetupStatus } from "../api";
import { ModelPicker } from "./ModelPicker";

type Tone = "success" | "attention" | "error" | "neutral";
type Note = { tone: "error" | "success"; text: string };

const stepIds = ["model", "github", "token", "convex", "review"] as const;

function sourceNote(field: SetupField | { source: SetupField["source"] }) {
  return field.source === "env" ? <span className="setup-source">Set in .env</span> : null;
}

/** A saved secret is never sent back, so the field says only that one is there. */
function secretPlaceholder(field: SetupField) {
  return field.set ? "•••••••• saved; leave blank to keep it" : "";
}

function Step({ id, number, title, tone, state, children }: { id: string; number: number; title: string; tone: Tone; state: string; children: ReactNode }) {
  return (
    <section className="card setup-step" id={`setup-${id}`} aria-labelledby={`setup-${id}-title`}>
      <header className="setup-step-head">
        <span className="setup-step-number mono" aria-hidden="true">{number}</span>
        <h2 id={`setup-${id}-title`}>{title}</h2>
        <span className="badge" data-tone={tone}>{state}</span>
      </header>
      {children}
    </section>
  );
}

function Message({ note }: { note?: Note }) {
  if (!note) return null;
  return note.tone === "error"
    ? <p className="message error-message" role="alert">{note.text}</p>
    : <p className="message success-message" role="status">{note.text}</p>;
}

export function SetupPage({ onChanged }: { onChanged: () => void }) {
  const [status, setStatus] = useState<SetupStatus>();
  const [loadError, setLoadError] = useState("");
  const load = useCallback(async () => {
    try {
      setStatus(await setupRequest<SetupStatus>("/api/setup", undefined, "GET"));
      setLoadError("");
    } catch (reason) {
      setLoadError(errorMessage(reason));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const loaded = Boolean(status);
  useEffect(() => {
    if (loaded && window.location.hash === "#setup-convex") document.getElementById("setup-convex")?.scrollIntoView();
  }, [loaded]);
  const changed = useCallback((next?: SetupStatus) => {
    if (next) setStatus(next);
    else void load();
    onChanged();
  }, [load, onChanged]);

  if (loadError) return <div className="setup-page"><p className="message error-message" role="alert">{loadError}</p></div>;
  if (!status) return <div className="setup-page"><p className="subtle" role="status">Loading setup…</p></div>;
  if (status.demo) {
    return (
      <div className="setup-page">
        <section className="card setup-step"><p className="subtle">Setup is off in demo mode: the demo uses fixtures, not a real GitHub, Convex or model.</p></section>
      </div>
    );
  }
  return (
    <div className="setup-page">
      <p className="subtle setup-intro">Connect a model, GitHub and Convex from here. Secrets are stored on this worker (mode 0600) and are never shown again after you save them. Values in .env still win.</p>
      {status.settingsError && <p className="message error-message" role="alert">{status.settingsError}</p>}
      <ModelStep status={status} onChanged={changed} />
      <GithubStep status={status} onChanged={changed} />
      <TokenStep status={status} onChanged={changed} />
      <ConvexStep status={status} onChanged={changed} />
      <ReviewStep />
    </div>
  );
}

type StepProps = { status: SetupStatus; onChanged: (next?: SetupStatus) => void };

/**
 * Says which settings of a step .env overrides, and why those fields are locked.
 * Only variable names reach the browser, never values.
 */
function EnvWarning({ keys }: { keys: string[] }) {
  if (!keys.length) return null;
  return (
    <p className="message warning-message" role="note">
      {keys.join(", ")} {keys.length === 1 ? "is" : "are"} set in .env, which overrides this page, so {keys.length === 1 ? "that field is" : "those fields are"} locked.
      To manage {keys.length === 1 ? "it" : "them"} here, remove {keys.length === 1 ? "that line" : "those lines"} from .env and restart the worker.
    </p>
  );
}

function ModelStep({ status, onChanged }: StepProps) {
  const { model, prefill } = status;
  const saved = model.provider.value;
  const [provider, setProvider] = useState<"ollama" | "openai" | "anthropic" | "openai-compatible" | "opencode">(saved === "openai" || saved === "anthropic" || saved === "openai-compatible" || saved === "opencode" ? saved : "ollama");
  const [ollamaUrl, setOllamaUrl] = useState(model.ollamaUrl.value ?? prefill.ollamaUrl);
  const [ollamaModel, setOllamaModel] = useState(model.ollamaModel.value ?? prefill.ollamaModel);
  const [openaiModel, setOpenaiModel] = useState(model.openaiModel.value ?? "");
  const [anthropicModel, setAnthropicModel] = useState(model.anthropicModel.value ?? "");
  const [compatibleUrl, setCompatibleUrl] = useState(model.compatibleUrl.value ?? "");
  const [compatibleModel, setCompatibleModel] = useState(model.compatibleModel.value ?? "");
  const [opencodeModel, setOpencodeModel] = useState(model.opencodeModel.value ?? "");
  const [opencodeGoModel, setOpencodeGoModel] = useState(model.opencodeGoModel.value ?? "");
  const [opencodePlan, setOpencodePlan] = useState<"paygo" | "go">(model.opencodePlan.value === "go" ? "go" : "paygo");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>();
  const keyField = provider === "openai" ? model.openaiKey : provider === "openai-compatible" ? model.compatibleKey : provider === "opencode" ? (opencodePlan === "go" ? model.opencodeGoKey : model.opencodeKey) : model.anthropicKey;
  const modelField = provider === "ollama" ? model.ollamaModel : provider === "openai" ? model.openaiModel : provider === "openai-compatible" ? model.compatibleModel : provider === "opencode" ? (opencodePlan === "go" ? model.opencodeGoModel : model.opencodeModel) : model.anthropicModel;
  const providerLocked = model.provider.source === "env";
  // Each field locks on its own: .env may set only some of them.
  const editable = provider === "ollama"
    ? [model.ollamaUrl.source, model.ollamaModel.source]
    : provider === "openai-compatible"
      ? [model.compatibleUrl.source, keyField.source, modelField.source]
      : provider === "opencode"
        ? [model.opencodePlan.source, keyField.source, modelField.source]
        : [keyField.source, modelField.source];
  const allLocked = providerLocked && editable.every((source) => source === "env");
  const currentModel = provider === "ollama" ? ollamaModel : provider === "openai" ? openaiModel : provider === "openai-compatible" ? compatibleModel : provider === "opencode" ? (opencodePlan === "go" ? opencodeGoModel : opencodeModel) : anthropicModel;
  const setCurrentModel = provider === "ollama" ? setOllamaModel : provider === "openai" ? setOpenaiModel : provider === "openai-compatible" ? setCompatibleModel : provider === "opencode" ? (opencodePlan === "go" ? setOpencodeGoModel : setOpencodeModel) : setAnthropicModel;
  // A key over plain http crosses the network unencrypted; local servers usually run that way, so warn rather than refuse.
  const requestBase = provider === "openai-compatible" ? compatibleUrl.trim() : provider === "opencode" ? model.opencodeBaseUrls[opencodePlan] : "";
  const keyOverHttp = /^http:\/\//i.test(requestBase) && Boolean(apiKey || keyField.set);
  const loadModels = useCallback(async () => {
    const body = provider === "ollama" ? { provider, ollamaUrl } : provider === "openai-compatible" ? { provider, baseUrl: compatibleUrl } : provider === "opencode" ? { provider, plan: opencodePlan } : { provider };
    const { models } = await setupRequest<{ models: ModelOption[] }>("/api/setup/models", body);
    return models;
  }, [provider, ollamaUrl, compatibleUrl, opencodePlan]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setNote(undefined);
    try {
      const body = provider === "ollama"
        ? { provider, ollamaUrl, model: ollamaModel }
        : { provider, model: currentModel, ...(provider === "openai-compatible" ? { baseUrl: compatibleUrl } : {}), ...(provider === "opencode" ? { plan: opencodePlan } : {}), ...(apiKey ? { apiKey } : {}) };
      const next = await setupRequest<SetupStatus & { hint?: string }>("/api/setup/model", body, "PUT");
      onChanged(next);
      setApiKey("");
      setNote({ tone: "success", text: `Saved. Press Test to ask the model a tiny review question.${next.hint ? ` ${next.hint}` : ""}` });
    } catch (reason) {
      setNote({ tone: "error", text: errorMessage(reason) });
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    setNote({ tone: "success", text: "Asking the model a tiny review question; a cold model can take a minute…" });
    try {
      const { result } = await setupRequest<{ result: SetupCheck }>("/api/setup/model/test");
      setNote(result.ok ? { tone: "success", text: `The model answered: ${result.detail}.` } : { tone: "error", text: `${result.detail}.${result.fix ? ` ${result.fix}` : ""}` });
    } catch (reason) {
      setNote({ tone: "error", text: errorMessage(reason) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Step id="model" number={1} title="Model provider" tone={saved ? "success" : "attention"} state={saved ? `${saved} · ${model.effectiveModel ?? ""}` : "Not set"}>
      <p className="subtle">The model that writes the reviews. Ollama runs on your own machine or network; OpenAI and Anthropic need an API key; an OpenAI-compatible server (LM Studio, llama.cpp, vLLM) needs its base URL; OpenCode needs an API key from its Console.</p>
      <EnvWarning keys={status.envOverrides.model} />
      <form className="setup-form" onSubmit={(event) => void save(event)}>
        <label><span className="setup-label">Provider {sourceNote(model.provider)}</span>
          <select value={provider} disabled={providerLocked || busy} onChange={(event) => setProvider(event.target.value as typeof provider)}>
            <option value="ollama">Ollama</option>
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="openai-compatible">OpenAI-compatible server</option>
            <option value="opencode">OpenCode</option>
          </select>
        </label>
        {provider === "ollama" ? (
          <label><span className="setup-label">Ollama address {sourceNote(model.ollamaUrl)}</span><input value={ollamaUrl} onChange={(event) => setOllamaUrl(event.target.value)} disabled={busy || model.ollamaUrl.source === "env"} spellCheck={false} placeholder="http://192.168.1.100:11434" /></label>
        ) : provider === "opencode" ? (
          <>
            <label><span className="setup-label">Plan {sourceNote(model.opencodePlan)}</span>
              <select value={opencodePlan} disabled={busy || model.opencodePlan.source === "env"} onChange={(event) => setOpencodePlan(event.target.value as "paygo" | "go")}>
                <option value="paygo">Zen (pay as you go)</option>
                <option value="go">Go (subscription)</option>
              </select>
            </label>
            {/* Under the plan row, full width, so the Provider and Plan fields stay level. */}
            <p className="setup-hint setup-wide">The Go tier (Go, Go Plus or Go Teams) is set in the OpenCode Console.</p>
            <label><span className="setup-label">API key {sourceNote(keyField)}</span><input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} disabled={busy || keyField.source === "env"} placeholder={secretPlaceholder(keyField) || "From the OpenCode Console"} /></label>
            <p className="setup-hint setup-wide">Create a key in the <a href="https://opencode.ai/console" target="_blank" rel="noopener noreferrer">OpenCode Console</a> (API keys → Create API key; it is shown once). Free models only work inside the OpenCode app, so the list shows paid models.</p>
            {opencodePlan === "go" && <p className="setup-hint setup-wide">Go has 5-hour, weekly and monthly usage limits. DeepSeek V4.1 Flash, DeepSeek V4 Pro and LongCat 2.5 need the Global region enabled in your OpenCode workspace.</p>}
          </>
        ) : provider === "openai-compatible" ? (
          <>
            <label><span className="setup-label">Base URL {sourceNote(model.compatibleUrl)}</span><input value={compatibleUrl} onChange={(event) => setCompatibleUrl(event.target.value)} disabled={busy || model.compatibleUrl.source === "env"} spellCheck={false} placeholder="http://192.168.1.50:1234/v1" /></label>
            <label><span className="setup-label">API key (optional) {sourceNote(keyField)}</span><input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} disabled={busy || keyField.source === "env"} placeholder={secretPlaceholder(keyField) || "Most local servers need none"} /></label>
          </>
        ) : (
          <label><span className="setup-label">API key {sourceNote(keyField)}</span><input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} disabled={busy || keyField.source === "env"} placeholder={secretPlaceholder(keyField)} /></label>
        )}
        <div className="setup-field-wide">
          <ModelPicker
            label="Model"
            value={currentModel}
            onChange={setCurrentModel}
            load={loadModels}
            disabled={busy}
            locked={modelField.source === "env"}
            reloadKey={`${provider}|${provider === "ollama" ? ollamaUrl : provider === "openai-compatible" ? compatibleUrl : provider === "opencode" ? opencodePlan : ""}|${keyField.set ? "key" : "nokey"}`}
          />
          {sourceNote(modelField)}
        </div>
        {keyOverHttp && <p className="message warning-message setup-wide" role="note">This base URL is plain http, so the API key travels unencrypted to the server. That is usual on a home network; use https if the server is reachable from elsewhere.</p>}
        <div className="setup-actions">
          <button className="button" type="submit" disabled={allLocked || busy}>Save</button>
          <button className="button" type="button" disabled={busy || !saved} onClick={() => void test()}>Test</button>
        </div>
      </form>
      <Message note={note} />
    </Step>
  );
}

function GithubStep({ status, onChanged }: StepProps) {
  const { github, prefill } = status;
  const appId = github.appId.value;
  const installed = Boolean(github.installationId.value);
  const [name, setName] = useState("");
  const [organization, setOrganization] = useState("");
  const [webhookUrl, setWebhookUrl] = useState(prefill.webhookUrl);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>();
  const [choices, setChoices] = useState<Array<{ id: number; account: string }>>([]);
  const locked = github.appId.source === "env";

  const create = async () => {
    setBusy(true);
    setNote(undefined);
    try {
      const { action, manifest } = await setupRequest<{ action: string; manifest: string }>("/api/setup/github/start", {
        ...(name ? { name } : {}), ...(organization ? { organization } : {}), webhookUrl,
      });
      // GitHub's manifest flow is a form POST to github.com; GitHub then shows its own confirmation page.
      const form = document.createElement("form");
      form.method = "post";
      form.action = action;
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = "manifest";
      input.value = manifest;
      form.append(input);
      document.body.append(form);
      form.submit();
    } catch (reason) {
      setNote({ tone: "error", text: errorMessage(reason) });
      setBusy(false);
    }
  };
  const install = async () => {
    setBusy(true);
    try {
      const { url } = await setupRequest<{ url: string }>("/api/setup/github/install");
      window.location.assign(url);
    } catch (reason) {
      setNote({ tone: "error", text: errorMessage(reason) });
      setBusy(false);
    }
  };
  const detect = async (installationId?: number) => {
    setBusy(true);
    setNote(undefined);
    try {
      const result = await setupRequest<{ saved?: { id: number; account: string }; installations: Array<{ id: number; account: string }>; status: SetupStatus }>(
        "/api/setup/github/detect", installationId ? { installationId } : {},
      );
      onChanged(result.status);
      setChoices(result.saved ? [] : result.installations);
      setNote(result.saved
        ? { tone: "success", text: `Installed on ${result.saved.account}.` }
        : result.installations.length
          ? { tone: "error", text: "The App is installed on more than one account. Choose the one this worker reviews." }
          : { tone: "error", text: "The App is not installed yet. Press Install on GitHub first." });
    } catch (reason) {
      setNote({ tone: "error", text: errorMessage(reason) });
    } finally {
      setBusy(false);
    }
  };

  const state = !appId ? "Not set" : installed ? "Installed" : "Install the App";
  return (
    <Step id="github" number={2} title="GitHub App" tone={!appId ? "attention" : installed ? "success" : "attention"} state={state}>
      <p className="subtle">Creates a private GitHub App with the review permissions and events, and stores its ID, private key and webhook secret on this worker. You confirm twice on GitHub: Create, then Install.</p>
      <EnvWarning keys={status.envOverrides.github} />
      {sourceNote(github.appId)}
      {appId && (
        <dl className="settings-pairs">
          <div><dt>App</dt><dd>{github.appUrl.value ? <a href={github.appUrl.value} target="_blank" rel="noopener noreferrer">{github.slug.value ?? appId}</a> : github.slug.value ?? appId}</dd></div>
          <div><dt>App ID</dt><dd className="mono">{appId}</dd></div>
          <div><dt>Installation</dt><dd className="mono">{github.installationId.value ?? "not installed"}</dd></div>
          <div><dt>Bot login</dt><dd className="mono">{github.botLogin.value ?? "—"}</dd></div>
          <div><dt>Private key</dt><dd>{github.privateKey.set ? "Stored on this worker" : "Missing"}</dd></div>
          <div><dt>Webhook secret</dt><dd>{github.webhookSecret.set ? "••••••••" : "Missing"}</dd></div>
        </dl>
      )}
      {!locked && (
        <details className="setup-details" open={!appId}>
          <summary>{appId ? "Create a new App instead" : "App details"}</summary>
          <div className="setup-form">
            <label>Webhook address<input value={webhookUrl} onChange={(event) => setWebhookUrl(event.target.value)} spellCheck={false} /></label>
            <label>App name (optional)<input value={name} onChange={(event) => setName(event.target.value)} placeholder="open-greptile-…" maxLength={34} spellCheck={false} /></label>
            <label>Organization (optional)<input value={organization} onChange={(event) => setOrganization(event.target.value)} placeholder="Leave blank for your own account" spellCheck={false} /></label>
            <p className="setup-hint">Permissions: {Object.entries(github.permissions).map(([key, value]) => `${key.replace("_", " ")} ${value}`).join(", ")}. Events: {github.events.join(", ")}.</p>
          </div>
        </details>
      )}
      <div className="setup-actions">
        {!locked && <button className={appId ? "button" : "button primary"} type="button" disabled={busy} onClick={() => void create()}>{appId ? "Create a new GitHub App" : "Set up GitHub"}</button>}
        {appId && <button className={installed ? "button" : "button primary"} type="button" disabled={busy || !github.slug.value} onClick={() => void install()}>Install on GitHub</button>}
        {appId && github.installationId.source !== "env" && <button className="button" type="button" disabled={busy} onClick={() => void detect()}>Detect installation</button>}
      </div>
      {choices.length > 1 && (
        <div className="setup-actions">
          {choices.map((choice) => <button key={choice.id} className="button" type="button" disabled={busy} onClick={() => void detect(choice.id)}>{choice.account}</button>)}
        </div>
      )}
      <Message note={note} />
      {appId && installed && <Repositories installationId={github.installationId.value ?? ""} />}
    </Step>
  );
}

/**
 * The repositories the installation reaches. The worker asks GitHub with a fresh installation
 * token that never reaches the browser. Changing access happens on GitHub's own page for the
 * installation, so the one control here is the link to it.
 */
function Repositories({ installationId }: { installationId: string }) {
  const [access, setAccess] = useState<RepositoryAccess>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setAccess(await setupRequest<RepositoryAccess>("/api/setup/github/repositories"));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load, installationId]);
  return (
    <section className="setup-repos" aria-labelledby="setup-repos-title">
      <div className="setup-repos-head">
        <h3 id="setup-repos-title">Repositories</h3>
        <span className="setup-repos-summary" role="status">
          {loading && !access ? "Asking GitHub…" : access ? `${access.total} ${access.total === 1 ? "repository" : "repositories"} · ${access.selection === "all" ? "All repositories" : "Only selected repositories"}` : ""}
        </span>
      </div>
      <p className="setup-hint">
        Open Greptile reviews pull requests only in these repositories. To add or remove one, use <strong>Manage on GitHub</strong>:
        it opens this installation on GitHub, the one place repository access is changed. Then press Refresh; reviews use the new access straight away.
      </p>
      <div className="setup-actions">
        {access && <a className="button" href={access.manageUrl} target="_blank" rel="noopener noreferrer">Manage on GitHub</a>}
        <button className="button" type="button" disabled={loading} onClick={() => void load()}>{loading ? "Refreshing…" : "Refresh"}</button>
      </div>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {access && access.repositories.length > 0 && (
        <ul className="setup-repo-list" aria-label={`Repositories on ${access.account}`}>
          {access.repositories.map((repo) => (
            <li key={repo.id}>
              <a className="mono" href={repo.url} target="_blank" rel="noopener noreferrer">{repo.fullName}</a>
              {repo.private && <small>private</small>}
            </li>
          ))}
        </ul>
      )}
      {access && access.total === 0 && <p className="subtle">The installation reaches no repositories yet. Add some with Manage on GitHub.</p>}
    </section>
  );
}

function TokenStep({ status, onChanged }: StepProps) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>();
  const field = status.workerToken;
  const generate = async () => {
    if (field.set && !window.confirm("Generate a new worker token? Convex must get the new one too: press Set up Convex afterwards.")) return;
    setBusy(true);
    try {
      const result = await setupRequest<{ token: string; status: SetupStatus }>("/api/setup/worker-token");
      setToken(result.token);
      onChanged(result.status);
      setNote(undefined);
    } catch (reason) {
      setNote({ tone: "error", text: errorMessage(reason) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Step id="token" number={3} title="Worker token" tone={field.set ? "success" : "attention"} state={field.set ? "Set" : "Not set"}>
      <p className="subtle">The shared secret the worker and Convex use to trust each other. Set up Convex creates one for you if it is missing and sends it to Convex.</p>
      {sourceNote(field)}
      {token && (
        <div className="setup-token">
          <p className="setup-hint">Shown once. You only need it if you set Convex up by hand (WORKER_TOKEN).</p>
          <code className="mono">{token}</code>
        </div>
      )}
      <div className="setup-actions">
        <button className="button" type="button" disabled={busy || field.source === "env"} onClick={() => void generate()}>{field.set ? "Generate a new token" : "Generate token"}</button>
      </div>
      <Message note={note} />
    </Step>
  );
}

function ConvexStep({ status, onChanged }: StepProps) {
  const { convex, github } = status;
  const [credential, setCredential] = useState("");
  const [deploymentUrl, setDeploymentUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState<boolean>();
  const [note, setNote] = useState<Note>();
  const [steps, setSteps] = useState<string[]>([]);
  const connected = Boolean(convex.deployKey.set && convex.siteUrl.value);
  const locked = convex.siteUrl.source === "env" && !convex.deployKey.set;

  const run = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setNote({ tone: "success", text: "Setting up Convex: this can take a minute while the functions deploy…" });
    setSteps([]);
    try {
      const result = await setupRequest<{ ok: boolean; steps: string[]; missingInstallation: boolean; status: SetupStatus }>("/api/setup/convex", {
        ...(credential ? { credential } : {}), ...(deploymentUrl ? { deploymentUrl } : {}),
      });
      setCredential("");
      setSteps(result.steps);
      setVerified(result.ok);
      onChanged(result.status);
      setNote(result.ok
        ? { tone: "success", text: result.missingInstallation ? "Convex is connected. It gets the GitHub installation automatically once you install the App." : "Convex is connected." }
        : { tone: "error", text: "Convex is not answering the worker yet; see the steps below." });
    } catch (reason) {
      setVerified(false);
      setNote({ tone: "error", text: errorMessage(reason) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Step id="convex" number={4} title="Convex" tone={verified ? "success" : "attention"} state={verified === true ? "Connected" : verified === false ? "Needs attention" : connected ? "Configured" : "Not connected"}>
      <p className="subtle">
        Convex queues the review jobs. Paste a <strong>team access token</strong> once (Convex dashboard → Team settings → Access tokens) and this worker creates or reuses
        an <span className="mono">open-greptile</span> project, deploys its functions with the included CLI and sets WORKER_TOKEN{github.installationId.value ? " and GITHUB_INSTALLATION_ID" : ""} there.
        A production deploy key with the environment-variable permission works too. <a href="https://dashboard.convex.dev" target="_blank" rel="noopener noreferrer">Open the Convex dashboard</a>.
      </p>
      <EnvWarning keys={status.envOverrides.convex} />
      {sourceNote(convex.siteUrl)}
      {connected && (
        <dl className="settings-pairs">
          <div><dt>Site</dt><dd className="mono">{convex.siteUrl.value}</dd></div>
          <div><dt>Deploy key</dt><dd>{convex.deployKey.source === "env" ? "From .env" : "•••••••• stored on this worker"}</dd></div>
        </dl>
      )}
      <form className="setup-form" onSubmit={(event) => void run(event)}>
        <label>{connected ? "New Convex key (optional)" : "Convex team access token or deploy key"}
          <input type="password" autoComplete="off" value={credential} onChange={(event) => setCredential(event.target.value)} disabled={busy || locked} placeholder={connected ? "Leave blank to use the saved key" : ""} />
        </label>
        {convex.deployKey.source === "setup" && <p className="setup-hint">Update Convex uses the saved key to deploy the worker functions if they’re missing.</p>}
        <details className="setup-details">
          <summary>Self-hosted or custom address</summary>
          <label>Deployment address<input value={deploymentUrl} onChange={(event) => setDeploymentUrl(event.target.value)} placeholder="https://happy-animal-123.convex.cloud" spellCheck={false} disabled={busy} /></label>
        </details>
        <div className="setup-actions">
          <button className={connected ? "button" : "button primary"} type="submit" disabled={busy || locked || (!credential && !connected)}>{connected ? "Update Convex" : "Set up Convex"}</button>
        </div>
      </form>
      {steps.length > 0 && <ul className="setup-results">{steps.map((step) => <li key={step}>{step}</li>)}</ul>}
      <Message note={note} />
    </Step>
  );
}

function ReviewStep() {
  const [results, setResults] = useState<SetupCheck[]>();
  const [ready, setReady] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const check = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await setupRequest<{ ready: boolean; results: SetupCheck[] }>("/api/setup/ready");
      setResults(result.results);
      setReady(result.ready);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };
  const stepLink = (step: string) => (stepIds as readonly string[]).includes(step) && step !== "review" ? `#setup-${step}` : undefined;
  return (
    <Step id="review" number={5} title="Ready check" tone={ready === undefined ? "neutral" : ready ? "success" : "error"} state={ready === undefined ? "Not run" : ready ? "Ready" : "Needs attention"}>
      <p className="subtle">Runs the same checks as <span className="mono">npm run doctor</span>: GitHub, the webhook secret, Convex and the worker token, a real model review of a tiny diff, and this worker's files.</p>
      <div className="setup-actions">
        <button className="button primary" type="button" disabled={busy} onClick={() => void check()}>{busy ? "Checking…" : "Check everything"}</button>
      </div>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {results && (
        <ul className="setup-checks">
          {results.map((result) => (
            <li key={result.name} data-ok={result.ok}>
              <span className="setup-check-state" data-tone={result.ok ? "success" : "error"}>{result.ok ? "Pass" : "Fail"}</span>
              <div>
                <strong>{result.name}</strong>
                <p>{result.detail}</p>
                {!result.ok && result.fix && <p className="setup-hint">{result.fix}{stepLink(result.step) && <> <a href={stepLink(result.step)}>Go to that step</a></>}</p>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {ready && <p className="message success-message" role="status">Everything passed. Open or update a pull request in an installed repository and its review appears in the inbox.</p>}
    </Step>
  );
}
