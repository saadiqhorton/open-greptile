import { describe, expect, it } from 'vitest';
import { SandboxImage, type DockerExec, type DockerResult } from './image.ts';

const OK: DockerResult = { code: 0, stdout: '', stderr: '' };
const MISSING: DockerResult = { code: 1, stdout: '', stderr: 'Error: No such image' };

/** A fake docker: answers by subcommand and records every call. A build waits until released. */
function fakeDocker(options: { daemon?: boolean; present?: boolean; build?: DockerResult } = {}) {
  const calls: string[][] = [];
  let present = options.present ?? false;
  let release: () => void = () => {};
  const buildGate = new Promise<void>((resolve) => { release = resolve; });
  const exec: DockerExec = async (args) => {
    calls.push(args);
    if (options.daemon === false) throw new Error('spawn docker ENOENT');
    if (args[0] === 'version') return { ...OK, stdout: '29.1.0\n' };
    if (args[0] === 'image') return present ? OK : MISSING;
    if (args[0] === 'build') {
      await buildGate;
      const result = options.build ?? OK;
      if (result.code === 0) present = true;
      return result;
    }
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  return { exec, calls, release: () => release() };
}

describe('SandboxImage.status', () => {
  it('reports Docker as unavailable when docker cannot start', async () => {
    const docker = fakeDocker({ daemon: false });
    expect(await new SandboxImage(docker.exec).status()).toEqual({
      docker: { available: false },
      image: { name: 'open-greptile-flowcheck:local', state: 'missing' },
    });
  });

  it('reports the Docker version and a ready or missing image', async () => {
    expect(await new SandboxImage(fakeDocker({ present: true }).exec).status()).toEqual({
      docker: { available: true, version: '29.1.0' },
      image: { name: 'open-greptile-flowcheck:local', state: 'ready' },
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
      name: 'open-greptile-flowcheck:local', state: 'failed', error: 'failed to fetch the base image',
    });
  });
});

describe('SandboxImage.ensure', () => {
  it('does not build an image that is already there', async () => {
    const docker = fakeDocker({ present: true });
    await new SandboxImage(docker.exec, 'img:test', '/context').ensure();
    expect(docker.calls.some((args) => args[0] === 'build')).toBe(false);
  });

  it('builds a missing image once for callers that arrive together', async () => {
    const docker = fakeDocker();
    const image = new SandboxImage(docker.exec, 'img:test', '/context');
    const first = image.ensure();
    const second = image.ensure();
    await new Promise((resolve) => setTimeout(resolve, 0));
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
    await new Promise((resolve) => setTimeout(resolve, 0));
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
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(waiting).rejects.toThrow('aborted');
    docker.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await image.status()).image).toMatchObject({ state: 'failed', error: 'no space left on device' });
  });
});
