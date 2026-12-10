/**
 * Review severity is P0/P1/P2 end to end (P1-05).
 *
 * Reviews stored before the change used four labels (critical/high/medium/low).
 * They are mapped on read, so old rows keep rendering without a rewrite.
 */
export type Severity = "P0" | "P1" | "P2";

export const severities: Severity[] = ["P0", "P1", "P2"];

/** Lower is more severe, so comparisons read like the old numeric scale. */
export const severityRank: Record<Severity, number> = { P0: 0, P1: 1, P2: 2 };

/** The confidence penalty follows the old four-level scale: P0 costs most. */
export const severityWeight: Record<Severity, number> = { P0: 4, P1: 3, P2: 2 };

const legacy: Record<string, Severity> = {
  critical: "P0",
  high: "P1",
  medium: "P2",
  low: "P2",
};

/** Maps a stored, requested, or model-supplied label to P0/P1/P2. */
export function normalizeSeverity(value: unknown): Severity | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.trim().toLowerCase();
  if (label === "p0" || label === "p1" || label === "p2") return label.toUpperCase() as Severity;
  return legacy[label];
}

export function isSeverity(value: unknown): value is Severity {
  return typeof value === "string" && severities.includes(value as Severity);
}

export function severityCounts(findings: ReadonlyArray<{ severity: Severity }>) {
  const counts = { p0: 0, p1: 0, p2: 0 };
  for (const finding of findings) counts[finding.severity.toLowerCase() as keyof typeof counts]++;
  return counts;
}

/**
 * Migrates a stored review in place-on-read. It only allocates when a finding
 * still carries a pre-P1-05 label, so a current review is returned unchanged.
 */
export function migrateReviewSeverities<T extends {
  findings: Array<{ severity: string }>;
  outsideDiff: Array<{ severity: string }>;
}>(review: T): T {
  const normalize = <F extends { severity: string }>(finding: F) => {
    const severity = normalizeSeverity(finding.severity);
    return severity && severity !== finding.severity ? { ...finding, severity } : finding;
  };
  const findings = review.findings.map(normalize);
  const outsideDiff = review.outsideDiff.map(normalize);
  const changed = findings.some((finding, index) => finding !== review.findings[index]) ||
    outsideDiff.some((finding, index) => finding !== review.outsideDiff[index]);
  return changed ? { ...review, findings, outsideDiff } : review;
}
