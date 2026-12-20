import type { ReviewStageName } from "../worker/types";

export const reviewSteps = [
  ["fetch", "Fetch the pull request"],
  ["preflight", "Check repository rules"],
  ["index", "Prepare review context"],
  ["model", "Run the AI review"],
  ["save", "Validate and save findings"],
  ["publish", "Publish to GitHub"],
] as const satisfies ReadonlyArray<readonly [ReviewStageName, string]>;

export function reviewStepLabel(stage: ReviewStageName | undefined) {
  return reviewSteps.find(([step]) => step === stage)?.[1];
}
