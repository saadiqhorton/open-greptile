import { describe, expect, it, vi } from "vitest";
import { mapWithConcurrency, withTimeout } from "./concurrency.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("mapWithConcurrency", () => {
  it("preserves input order when items finish at different times", async () => {
    const items = [0, 1, 2, 3, 4, 5, 6, 7];
    const results = await mapWithConcurrency(items, 3, async (item) => {
      await sleep((7 - item) * 3);
      return item * 10;
    });

    expect(results).toEqual(
      items.map((item) => ({ status: "fulfilled", value: item * 10 })),
    );
  });

  it("never runs more than `limit` calls at once", async () => {
    let active = 0;
    let maxActive = 0;
    const limit = 4;

    await mapWithConcurrency(Array.from({ length: 20 }, (_, i) => i), limit, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(2 + (item % 3));
      active -= 1;
      return item;
    });

    expect(maxActive).toBe(limit);
    expect(active).toBe(0);
  });

  it("captures a failing item as a rejected result and still runs the others", async () => {
    const started: number[] = [];
    const results = await mapWithConcurrency([1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      if (item === 2) throw new Error("boom");
      return item;
    });

    expect(started.sort()).toEqual([1, 2, 3, 4]);
    expect(results[0]).toEqual({ status: "fulfilled", value: 1 });
    expect(results[1].status).toBe("rejected");
    expect((results[1] as PromiseRejectedResult).reason).toEqual(new Error("boom"));
    expect(results[2]).toEqual({ status: "fulfilled", value: 3 });
    expect(results[3]).toEqual({ status: "fulfilled", value: 4 });
  });

  it("captures synchronous throws as rejected results", async () => {
    const results = await mapWithConcurrency([1], 1, (): Promise<number> => {
      throw new Error("sync");
    });

    expect(results[0].status).toBe("rejected");
  });

  it("returns an empty array for empty input", async () => {
    await expect(mapWithConcurrency([], 5, async (x: number) => x)).resolves.toEqual([]);
  });

  it.each([0, -1, 17, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "throws RangeError for invalid limit %s",
    async (limit) => {
      await expect(mapWithConcurrency([1], limit, async (x) => x)).rejects.toThrow(RangeError);
    },
  );

  it("accepts the boundary limits 1 and 16", async () => {
    await expect(mapWithConcurrency([1], 1, async (x) => x)).resolves.toHaveLength(1);
    await expect(mapWithConcurrency([1], 16, async (x) => x)).resolves.toHaveLength(1);
  });
});

describe("withTimeout", () => {
  it("resolves with the value when the promise settles in time", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 1000, "step")).resolves.toBe("ok");
  });

  it("rejects with a timeout error when the timer fires first", async () => {
    const never = new Promise<never>(() => {});
    await expect(withTimeout(never, 5, "setup")).rejects.toThrow(
      new Error("setup timed out after 5 ms"),
    );
  });

  it("passes inner rejections through unchanged", async () => {
    const inner = new Error("inner failure");
    await expect(withTimeout(Promise.reject(inner), 1000, "step")).rejects.toBe(inner);
  });

  it("clears its timer once the promise settles", async () => {
    vi.useFakeTimers();
    try {
      const result = withTimeout(Promise.resolve(1), 60_000, "quick");
      await expect(result).resolves.toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
