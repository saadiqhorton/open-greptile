import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DockerExec } from '../sandbox/image.ts';
import type { EnvironmentBuild, EnvironmentConfig } from '../types.ts';
import { buildEnvironment, removeSnapshot } from './build.ts';
import type { EnvironmentStore } from './store.ts';

const MAX_CONCURRENT_BUILDS = 2;
const KEPT_SNAPSHOTS = 2;

export type EnvironmentServiceErrorCode = 'build_running' | 'not_configured' | 'not_found';

export class EnvironmentServiceError extends Error {
  readonly code: EnvironmentServiceErrorCode;

  constructor(code: EnvironmentServiceErrorCode, message: string) {
    super(message);
    this.name = 'EnvironmentServiceError';
    this.code = code;
  }
}

export type CheckoutFn = (
  owner: string,
  repo: string,
  directory: string,
  signal?: AbortSignal,
) => Promise<{ commit: string }>;

export interface EnvironmentServiceDeps {
  store: EnvironmentStore;
  exec: DockerExec;
  baseImage: { name: string; ensure(signal?: AbortSignal): Promise<void> };
  workRoot: string;
  checkout: CheckoutFn;
  build?: typeof buildEnvironment;
  now?: () => number;
}

interface Settings {
  config: EnvironmentConfig;
  variables: Record<string, string>;
}

interface Running {
  id: string;
  controller: AbortController;
}

function repoKey(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

/**
 * Runs environment builds in the background: at most two at once, one per repository, each from a
 * fresh checkout. Keeps the two newest snapshots per repository.
 */
export class EnvironmentService {
  readonly #store: EnvironmentStore;
  readonly #exec: DockerExec;
  readonly #baseImage: EnvironmentServiceDeps['baseImage'];
  readonly #workRoot: string;
  readonly #checkout: CheckoutFn;
  readonly #build: typeof buildEnvironment;
  readonly #now: () => number;
  readonly #running = new Map<string, Running>();
  readonly #pending = new Map<string, Promise<EnvironmentBuild>>();
  readonly #waiting: Array<() => void> = [];
  #activeBuilds = 0;

  constructor(deps: EnvironmentServiceDeps) {
    this.#store = deps.store;
    this.#exec = deps.exec;
    this.#baseImage = deps.baseImage;
    this.#workRoot = deps.workRoot;
    this.#checkout = deps.checkout;
    this.#build = deps.build ?? buildEnvironment;
    this.#now = deps.now ?? (() => Date.now());
  }

  /** Records a building build and returns it at once. The build finishes in the background. */
  async startBuild(owner: string, repo: string): Promise<EnvironmentBuild> {
    if (this.#running.has(repoKey(owner, repo))) {
      throw new EnvironmentServiceError('build_running', 'a build is already running for this repository');
    }
    const config = this.#store.getConfig(owner, repo);
    if (config === undefined) {
      throw new EnvironmentServiceError('not_configured', 'the environment has no saved settings');
    }
    const start: EnvironmentBuild = {
      id: randomUUID(),
      owner,
      repo,
      configHash: this.#store.configHash(owner, repo),
      commit: '',
      status: 'building',
      log: '',
      startedAt: this.#now(),
    };
    this.#store.saveBuild(start);
    this.#launch(start, { config, variables: this.#store.readVariableValues(owner, repo) });
    return start;
  }

  /** Resolves with the build's final record. Builds that already finished resolve from the store. */
  async waitForBuild(id: string): Promise<EnvironmentBuild> {
    const pending = this.#pending.get(id);
    if (pending !== undefined) return pending;
    const build = this.#store.getBuild(id);
    if (build === undefined) {
      throw new EnvironmentServiceError('not_found', 'build not found');
    }
    return build;
  }

  /** Aborts the repository's running or queued build and resolves once it has stopped. */
  async cancelBuild(owner: string, repo: string): Promise<void> {
    const running = this.#running.get(repoKey(owner, repo));
    if (running === undefined) return;
    running.controller.abort();
    await this.#pending.get(running.id);
  }

  /** The newest succeeded build that still has its image and matches the saved settings. */
  currentOrNewer(owner: string, repo: string): EnvironmentBuild | undefined {
    return this.#store.currentBuild(owner, repo);
  }

  /** Forgets every snapshot of the repository, so the next run needs a new build, and removes their images. */
  async invalidate(owner: string, repo: string): Promise<void> {
    await this.#forgetSnapshots(owner, repo, 0);
  }

  /** Marks builds left 'building' by a previous worker as failed. */
  recover(): void {
    const now = this.#now();
    for (const build of this.#store.buildsWithStatus('building')) {
      if (this.#pending.has(build.id)) continue;
      const note = 'the worker stopped before this build finished';
      this.#store.saveBuild({
        ...build,
        status: 'failed',
        log: build.log === '' ? note : `${build.log}\n${note}`,
        finishedAt: now,
      });
    }
  }

  #launch(start: EnvironmentBuild, settings: Settings): void {
    const key = repoKey(start.owner, start.repo);
    const controller = new AbortController();
    this.#running.set(key, { id: start.id, controller });
    const done = this.#execute(start, settings, controller.signal).finally(() => {
      if (this.#running.get(key)?.id === start.id) this.#running.delete(key);
      this.#pending.delete(start.id);
    });
    this.#pending.set(start.id, done);
  }

  async #execute(start: EnvironmentBuild, settings: Settings, signal: AbortSignal): Promise<EnvironmentBuild> {
    try {
      await this.#acquire(signal);
    } catch {
      const cancelled = this.#stopped(start, signal, 'cancelled while waiting for a free build slot');
      this.#store.saveBuild(cancelled);
      return cancelled;
    }
    let finished: EnvironmentBuild;
    try {
      finished = await this.#runBuild(start, settings, signal);
    } finally {
      this.#release();
    }
    this.#store.saveBuild(finished);
    if (finished.status === 'succeeded') {
      await this.#forgetSnapshots(start.owner, start.repo, KEPT_SNAPSHOTS);
    }
    return finished;
  }

  async #runBuild(start: EnvironmentBuild, settings: Settings, signal: AbortSignal): Promise<EnvironmentBuild> {
    const { owner, repo } = start;
    const workspace = join(this.#workRoot, 'checkouts', start.id);
    // The build owns its egress lease: buildEnvironment starts and releases the allowlist proxy itself.
    try {
      try {
        signal.throwIfAborted();
        await this.#baseImage.ensure(signal);
        signal.throwIfAborted();
      } catch {
        return this.#stopped(start, signal, 'the base image is not ready');
      }

      let commit: string;
      try {
        signal.throwIfAborted();
        ({ commit } = await this.#checkout(owner, repo, workspace, signal));
        signal.throwIfAborted();
      } catch {
        return this.#stopped(start, signal, 'the repository checkout failed');
      }

      signal.throwIfAborted();
      return await this.#build({
        owner,
        repo,
        commit,
        configHash: start.configHash,
        config: settings.config,
        variables: settings.variables,
        workspace,
        workRoot: this.#workRoot,
        baseImage: this.#baseImage.name,
        exec: this.#exec,
        now: this.#now,
        id: start.id,
        signal,
        onUpdate: (build) => this.#store.saveBuild(build),
      });
    } catch {
      return this.#stopped(start, signal, 'the environment build could not start');
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => {});
    }
  }

  #stopped(start: EnvironmentBuild, signal: AbortSignal, log: string): EnvironmentBuild {
    return { ...start, status: signal.aborted ? 'cancelled' : 'failed', log, finishedAt: this.#now() };
  }

  /** Forgets every snapshot after the newest `keep` ones. The record loses its image before the image is removed. */
  async #forgetSnapshots(owner: string, repo: string, keep: number): Promise<void> {
    for (const { id, image } of this.#store.snapshots(owner, repo).slice(keep)) {
      this.#store.clearImage(id);
      await removeSnapshot(image, this.#exec).catch(() => {});
    }
  }

  #acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.#activeBuilds < MAX_CONCURRENT_BUILDS) {
      this.#activeBuilds += 1;
      return Promise.resolve();
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const grant = () => {
      signal.removeEventListener('abort', cancel);
      resolve();
    };
    const cancel = () => {
      this.#waiting.splice(this.#waiting.indexOf(grant), 1);
      reject(signal.reason);
    };
    this.#waiting.push(grant);
    signal.addEventListener('abort', cancel, { once: true });
    return promise;
  }

  #release(): void {
    const next = this.#waiting.shift();
    if (next !== undefined) {
      next();
    } else {
      this.#activeBuilds -= 1;
    }
  }
}
