import { describe, expect, it, vi } from 'vitest';
import { createBrowserGetter } from './run-flow.mjs';

describe('browser start', () => {
  it('tries again after a failed launch', async () => {
    const browser = { name: 'chromium' };
    const launch = vi.fn()
      .mockRejectedValueOnce(new Error('spawn failed'))
      .mockResolvedValueOnce(browser);
    const state = {};
    const getBrowser = createBrowserGetter(launch, state);

    await expect(getBrowser()).rejects.toThrow('spawn failed');
    await expect(getBrowser()).resolves.toBe(browser);
    expect(state.browser).toBe(browser);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('launches once while a launch is in progress', async () => {
    const browser = { name: 'chromium' };
    const launch = vi.fn().mockResolvedValue(browser);
    const getBrowser = createBrowserGetter(launch, {});
    const [first, second] = await Promise.all([getBrowser(), getBrowser()]);
    expect(first).toBe(browser);
    expect(second).toBe(browser);
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
