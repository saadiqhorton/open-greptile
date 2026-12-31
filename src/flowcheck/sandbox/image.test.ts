import { describe, expect, it } from 'vitest';
import { SANDBOX_IMAGE, SandboxImage, type DockerExec, type DockerResult } from './image.ts';

const OK: DockerResult = { code: 0, stdout: '', stderr: '' };
const MISSING: DockerResult = { code: 1, stdout: '', stderr: 'Error: No such image' };

/**
 * A fake docker: answers by subcommand, tracks which image names exist, and records every call.
 * A build waits until released and then creates the tag it was given.
 */
function fakeDocker(options: { daemon?: boolean; images?: string[]; build?: DockerResult } = {}) {
  const calls: string[][] = [];
  const images = new Set(options.images ?? []);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let builds = 0;
  const exec: DockerExec = async (args) => {
    calls.push(args);
    if (options.daemon === false) throw new Error('spawn docker ENOENT');
    if (args[0] === 'version') return { ...OK, stdout: '29.1.0\n' };
    if (args[0] === 'image') return images.has(args.at(-1) ?? '') ? OK : MISSING;
    if (args[0] === 'build') {
      if (++builds === 1) started.resolve();
      await gate.promise;
      const result = options.build ?? OK;
      if (result.code === 0) images.add(args[args.indexOf('-t') + 1] ?? '');
      return result;
    }
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  return { exec, calls, images, started: started.promise, release: gate.resolve };
}

describe('SandboxImage.status', () => {
  it('reports Docker as unavailable when docker cannot start', async () => {
    const docker = fakeDocker({ daemon: false });
    expect(await new SandboxImage(docker.exec).status()).toEqual({
      docker: { available: false },
      image: { name: SANDBOX_IMAGE, state: 'missing' },
    });
  });

  it('reports the Docker version and a ready or missing image', async () => {
    expect(await new SandboxImage(fakeDocker({ images: [SANDBOX_IMAGE] }).exec).status()).toEqual({
      docker: { available: true, version: '29.1.0' },
      image: { name: SANDBOX_IMAGE, state: 'ready' },
    });
    expect((await new SandboxImage(fakeDocker().exec).status()).image.state).toBe('missing');
  });

  it('reports building during a build, then the last line of a failed build', async () => {
    const docker = fakeDocker({ build: { code: 1, stdout: '', stderr: 'step 1\nfailed to fetch the base image\n' } });
    const image = new SandboxImage(docker.exec);
    const build = image.build();
    expect((await image.status()).image.state).toBe('building');
    docker.release();
    await expect(build).rejects.toThrow('failed to fetch the base image');
    expect((await image.status()).image).toEqual({
      name: SANDBOX_IMAGE, state: 'failed', error: 'failed to fetch the base image',
    });
  });

  it('does not treat an older cached tag as the current image', async () => {
    const legacy = 'open-greptile-flowcheck:local';
    const docker = fakeDocker({ images: [legacy] });
    const image = new SandboxImage(docker.exec);

    // The old image alone leaves the current one missing, so ensure() cannot skip the build.
    expect((await image.status()).image).toEqual({ name: SANDBOX_IMAGE, state: 'missing' });

    const ready = image.ensure();
    await docker.started;
    docker.release();
    await ready;

    // Exactly one build ran (against the name status reports) and its result is what status now shows.
    expect(docker.calls.filter((args) => args[0] === 'build')).toHaveLength(1);
    expect((await image.status()).image).toEqual({ name: SANDBOX_IMAGE, state: 'ready' });
    // The old image is left exactly as it was: no rebuild, retag or removal.
    expect(docker.calls.some((args) => args.some((value) => value === legacy))).toBe(false);
    expect(docker.images.has(legacy)).toBe(true);
  });
});

describe('SandboxImage.ensure', () => {
  it('does not build an image that is already there', async () => {
    const docker = fakeDocker({ images: ['img:test'] });
    await new SandboxImage(docker.exec, 'img:test', '/context').ensure();
    expect(docker.calls.some((args) => args[0] === 'build')).toBe(false);
  });

  it('builds a missing image once for callers that arrive together', async () => {
    const docker = fakeDocker();
    const image = new SandboxImage(docker.exec, 'img:test', '/context');
    const first = image.ensure();
    const second = image.ensure();
    await docker.started;
    docker.release();
    await Promise.all([first, second]);
    expect(docker.calls.filter((args) => args[0] === 'build')).toEqual([['build', '-t', 'img:test', '/context']]);
    expect((await image.status()).image.state).toBe('ready');
  });

  it('stops waiting when the caller aborts, while the build carries on', async () => {
    const docker = fakeDocker();
    const image = new SandboxImage(docker.exec);
    const controller = new AbortController();
    const waiting = image.ensure(controller.signal);
    await docker.started;
    controller.abort();
    await expect(waiting).rejects.toThrow('aborted');
    expect((await image.status()).image.state).toBe('building');
    docker.release();
    await image.build();
    expect((await image.status()).image.state).toBe('ready');
  });

  it('starts no build for a caller that is already cancelled', async () => {
    const docker = fakeDocker();
    const controller = new AbortController();
    controller.abort();
    await expect(new SandboxImage(docker.exec).ensure(controller.signal)).rejects.toThrow();
    expect(docker.calls).toEqual([]);
  });

  it('keeps the worker up when a build nobody waits for fails', async () => {
    const docker = fakeDocker({ build: { code: 1, stdout: '', stderr: 'no space left on device' } });
    const image = new SandboxImage(docker.exec);
    const controller = new AbortController();
    const waiting = image.ensure(controller.signal);
    await docker.started;
    const build = image.build();
    build.catch(() => {});
    controller.abort();
    await expect(waiting).rejects.toThrow('aborted');
    docker.release();
    await expect(build).rejects.toThrow('no space left on device');
    expect(docker.calls.filter((args) => args[0] === 'build')).toHaveLength(1);
    expect((await image.status()).image).toMatchObject({ state: 'failed', error: 'no space left on device' });
  });
});
