import { describe, expect, it } from "vitest";
import type { Job } from "./api";
import { isReviewing, jobOutcome, jobStatus, statusTone } from "./format";

const progress = { stage: "model", completed: ["fetch", "index"], automatic: false } as unknown as Job["progress"];
const job = (fields: Partial<Job>): Job => ({ id: "j", owner: "o", repo: "r", number: 1, head: "h", status: "running", createdAt: 0, progress, ...fields });

describe("a running job's label", () => {
  it("says Reviewing while this worker reviews it", () => {
    expect(jobStatus(job({}))).toBe("Reviewing");
    expect(isReviewing(job({}))).toBe(true);
    expect(statusTone(job({}))).toBe("attention");
  });

  it("says Waiting when an older worker sends no progress for it", () => {
    expect(jobStatus(job({ progress: undefined }))).toBe("Waiting");
  });

  it("says Waiting, in a neutral tone, when its lease belongs to a stopped worker", () => {
    const idle = job({ idle: true });
    expect(jobStatus(idle)).toBe("Waiting");
    expect(jobOutcome(idle)).toEqual({ label: "Waiting", tone: "neutral" });
    expect(isReviewing(idle)).toBe(false);
  });
});
