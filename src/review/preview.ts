import { commentTypes, type CommentType, type ReviewPolicy } from "./policy.ts";
import { severities, severityRank, type Severity } from "./severity.ts";
import { renderFindingComment } from "./summary.ts";

/**
 * The rule tester (P2-06).
 *
 * It answers "what would be posted for this diff?" from the policy alone: no
 * model runs, so the same sample always gets the same answer. Every decision
 * here is the one `runReview` makes after validation, in the same order: the
 * comment type, then the nitpick budget, then the minimum severity.
 */

export interface PreviewSample {
  severity: Severity;
  category: CommentType;
  nitpick: boolean;
}

export interface SampleVerdict extends PreviewSample {
  posted: boolean;
  /** Why the finding would not be posted. */
  reason?: string;
  /** The GitHub comment the reviewer would post, for a posted sample. */
  comment?: string;
}

export interface PolicyPreview {
  /** Paths the sample diff touches, in diff order. */
  files: string[];
  /** The structured rules that apply, and the files each one covers. */
  rules: Array<{ path: string; content: string; appliesTo: string[] }>;
  /** The minimum severity per changed file, after strictness and rule severities. */
  minimumSeverity: Record<string, Severity>;
  commentTypes: CommentType[];
  nitpickLimit: number | "unlimited";
  samples: SampleVerdict[];
}

const diffHeader = /^diff --git a\/(.+) b\/(.+)$/gm;

/** The new-side paths of a unified diff, without shelling out to git. */
export function changedPathsFromDiff(diff: string, limit = 20): string[] {
  const paths: string[] = [];
  for (const match of diff.matchAll(diffHeader)) {
    const path = match[2]?.trim();
    if (path && !paths.includes(path)) paths.push(path);
    if (paths.length >= limit) break;
  }
  return paths;
}

/** The three severities crossed with the three comment types, plus one nitpick. */
export function defaultSamples(): PreviewSample[] {
  const samples: PreviewSample[] = [];
  for (const severity of severities) {
    for (const category of commentTypes) samples.push({ severity, category, nitpick: false });
  }
  samples.push({ severity: "P2", category: "logic", nitpick: true });
  return samples;
}

export function policyPreview(
  policy: ReviewPolicy,
  diff: string,
  samples: PreviewSample[] = defaultSamples(),
): PolicyPreview {
  const files = changedPathsFromDiff(diff);
  // A diff with no file header still gets an answer about the comment settings,
  // read as if the sample were a file at the repository root.
  const samplePath = files[0] ?? "sample.ts";
  const rules = policy.rules(files);
  const minimumSeverity: Record<string, Severity> = {};
  for (const file of files) minimumSeverity[file] = policy.minimumSeverity(file);
  const types = policy.commentTypes(samplePath);
  const nitpickLimit = policy.nitpickLimit(samplePath);
  const minimum = policy.minimumSeverity(samplePath);

  let nitpicks = 0;
  const verdicts = samples.map((sample): SampleVerdict => {
    if (!types.has(sample.category)) {
      return { ...sample, posted: false, reason: `${sample.category} comments are turned off` };
    }
    if (sample.nitpick) {
      if (nitpicks >= nitpickLimit) {
        return {
          ...sample,
          posted: false,
          reason: nitpickLimit === 0 ? "nitpicks are turned off" : `the nitpick budget of ${nitpickLimit} is spent`,
        };
      }
      nitpicks++;
    }
    if (severityRank[sample.severity] > severityRank[minimum]) {
      return {
        ...sample,
        posted: false,
        reason: `below the minimum severity ${minimum} for ${files[0] ?? "this review"}`,
      };
    }
    return {
      ...sample,
      posted: true,
      comment: renderFindingComment({
        path: files[0] ?? "src/example.ts",
        line: 1,
        side: "RIGHT",
        severity: sample.severity,
        title: "Sample finding",
        body: "This is how a posted finding reads. The rule tester never calls a model.",
      }),
    };
  });

  return {
    files,
    rules,
    minimumSeverity,
    commentTypes: [...types],
    nitpickLimit: Number.isFinite(nitpickLimit) ? nitpickLimit : "unlimited",
    samples: verdicts,
  };
}
