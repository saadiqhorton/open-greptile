import type { ReviewResult } from '../../review/index.ts';

/**
 * CLI-85 and CLI-86: a local review as the REST Review object that GET /v1/code-reviews/{id}
 * returns. A local run stores no custom rules and produces no citations, so both are empty.
 */
export function restReviewOf(result: ReviewResult) {
  return {
    status: 'COMPLETED',
    tier: result.tier ?? 'BASE',
    result: {
      body: result.summary,
      confidenceScore: result.confidence,
      findings: [...result.findings, ...result.outsideDiff].map((finding) => ({
        filePath: finding.path,
        lineStart: finding.line,
        severity: finding.severity,
        title: finding.title,
        body: finding.body,
      })),
      customRules: [],
      citations: [],
    },
  };
}
