// A review keeps its coordinator lease through one failed renewal and stops only when
// the lease is really lost: the job changed, or two renewals in a row failed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leaseHeartbeat } from './lease-heartbeat.ts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const failure = (code: string) => Object.assign(new Error(code), { code });

describe('the lease heartbeat', () => {
  it('keeps the review running through one failed renewal', async () => {
    const results = [failure('convex_request_failed'), undefined, failure('convex_request_failed'), undefined];
    const renew = vi.fn(async () => { const next = results.shift(); if (next) throw next; });
    const onLost = vi.fn();
    const stop = leaseHeartbeat(renew, onLost, 1000);
    await vi.advanceTimersByTimeAsync(4000);
    stop();
    expect(renew).toHaveBeenCalledTimes(4);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('stops the review after two failed renewals in a row', async () => {
    const renew = vi.fn(async () => { throw failure('convex_request_failed'); });
    const onLost = vi.fn();
    const stop = leaseHeartbeat(renew, onLost, 1000);
    await vi.advanceTimersByTimeAsync(5000);
    stop();
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledWith('convex_request_failed');
    // No renewals after the lease is reported lost.
    expect(renew).toHaveBeenCalledTimes(2);
  });

  it('stops at once when the coordinator says the job changed', async () => {
    const renew = vi.fn(async () => { throw failure('job_changed'); });
    const onLost = vi.fn();
    const stop = leaseHeartbeat(renew, onLost, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    stop();
    expect(onLost).toHaveBeenCalledWith('job_changed');
  });

  it('stops renewing when the review finishes', async () => {
    const renew = vi.fn(async () => {});
    const stop = leaseHeartbeat(renew, vi.fn(), 1000);
    await vi.advanceTimersByTimeAsync(2000);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(renew).toHaveBeenCalledTimes(2);
  });
});
