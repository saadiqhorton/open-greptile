import { useEffect, useState } from "react";
import type { MouseEvent } from "react";
import { errorMessage, request } from "../api";
import type { Severity } from "../../review/severity.ts";
import type { SecurityOverview, SecurityOverviewFinding } from "../../worker/analytics-types.ts";
import { reviewLink, shownFinding } from "../security-overview.ts";
import "../analytics.css";
import "../security-overview.css";

const severities: Severity[] = ["P0", "P1", "P2"];
const severityNames: Record<Severity, string> = {
  P0: "P0: must fix before merge",
  P1: "P1: real defect in changed code",
  P2: "P2: non-blocking quality feedback",
};

function dayLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

function FindingDetail({ finding, onOpenReview }: { finding: SecurityOverviewFinding; onOpenReview: (review: string) => void }) {
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    onOpenReview(finding.reviewId);
  };
  return (
    <article className="security-detail" aria-label="Finding detail">
      <p className="security-detail-meta">
        <span className="sev" data-severity={finding.severity}>{finding.severity}</span>
        <span className="mono">{finding.repository} #{finding.number}</span>
      </p>
      <h3>{finding.title}</h3>
      <p className="mono security-detail-location">{finding.path}:{finding.line}</p>
      <section aria-label="Why it was flagged">
        <h4>Why it was flagged</h4>
        <p className="security-detail-body">{finding.body}</p>
        <p className="security-detail-facts">
          {finding.category ? <>Flagged as <strong>{finding.category}</strong>. </> : null}
          First posted {new Date(finding.firstSeenAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}
          {finding.author ? <> by <span className="mono">{finding.author}</span></> : null}.
        </p>
      </section>
      <a className="button" href={reviewLink(finding.reviewId)} onClick={open}>Open pull request review</a>
    </article>
  );
}

/**
 * Security Overview: the open security findings on open pull requests, from `GET /api/security`. Each finding opens a detail
 * panel that explains why it was flagged and links to its review in this dashboard.
 */
export function SecurityOverviewPage({ onOpenReview }: { onOpenReview: (review: string) => void }) {
  const [report, setReport] = useState<SecurityOverview>();
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    request<SecurityOverview>("/api/security", { signal: controller.signal })
      .then(setReport)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, []);

  if (error) return <section className="security-page" aria-label="Security Overview"><p className="message error-message" role="alert">{error}</p></section>;
  if (!report) return <section className="security-page" aria-label="Security Overview"><p className="analytics-loading" role="status">Loading security findings…</p></section>;

  const shown = shownFinding(report.findings, selectedId);
  const bySeverity = Object.fromEntries(report.severities.map((entry) => [entry.severity, entry])) as Record<Severity, SecurityOverview["severities"][number]>;
  const newTotal = report.newByDay.reduce((sum, day) => sum + day.P0 + day.P1 + day.P2, 0);

  return (
    <section className="security-page" aria-label="Security Overview">
      <dl className="analytics-metrics">
        <div className="analytics-metric"><dt>Open security findings</dt><dd>{report.findingCount}</dd></div>
        {severities.map((severity) => (
          <div className="analytics-metric" key={severity}><dt>{severity}</dt><dd>{bySeverity[severity].findings}</dd></div>
        ))}
        <div className="analytics-metric"><dt>Affected pull requests</dt><dd>{report.pullRequestCount}</dd></div>
      </dl>

      {report.findingCount === 0 ? (
        <p className="security-empty">No open security findings on open pull requests.</p>
      ) : (
        <div className="security-grid">
          <div className="security-column">
            <section aria-labelledby="security-severity-heading">
              <h2 id="security-severity-heading">Open findings by severity</h2>
              <table className="security-table">
                <thead><tr><th scope="col">Severity</th><th scope="col">Open findings</th><th scope="col">Pull requests</th></tr></thead>
                <tbody>
                  {severities.map((severity) => (
                    <tr key={severity}>
                      <th scope="row"><span className="sev" data-severity={severity} title={severityNames[severity]}>{severity}</span></th>
                      <td>{bySeverity[severity].findings}</td>
                      <td>{bySeverity[severity].pullRequests}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section aria-labelledby="security-repositories-heading">
              <h2 id="security-repositories-heading">Repositories with the most findings</h2>
              <ul className="security-list">
                {report.repositories.map((repository) => (
                  <li key={repository.repository}><span className="mono">{repository.repository}</span> <span>{repository.findings}</span></li>
                ))}
              </ul>
            </section>

            <section aria-labelledby="security-new-heading">
              <h2 id="security-new-heading">New findings, last 14 days</h2>
              <p className="security-note">{newTotal} new open findings, by the day they were first posted.</p>
              <table className="security-table">
                <thead><tr><th scope="col">Day</th><th scope="col">P0</th><th scope="col">P1</th><th scope="col">P2</th></tr></thead>
                <tbody>
                  {report.newByDay.map((day) => (
                    <tr key={day.date}>
                      <th scope="row"><time dateTime={day.date}>{dayLabel(day.date)}</time></th>
                      <td>{day.P0}</td>
                      <td>{day.P1}</td>
                      <td>{day.P2}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>

          <div className="security-column">
            <section aria-labelledby="security-prs-heading">
              <h2 id="security-prs-heading">Affected pull requests</h2>
              <table className="security-table">
                <thead><tr><th scope="col">Pull request</th><th scope="col">Findings</th><th scope="col">Worst</th></tr></thead>
                <tbody>
                  {report.pullRequests.map((pull) => (
                    <tr key={`${pull.repository}#${pull.number}`}>
                      <th scope="row">
                        {pull.pullRequest ? <a href={pull.pullRequest} target="_blank" rel="noreferrer"><span className="mono">{pull.repository} #{pull.number}</span></a> : <span className="mono">{pull.repository} #{pull.number}</span>}
                        {pull.title && <span className="security-pull-title"> {pull.title}</span>}
                      </th>
                      <td>{pull.findings}</td>
                      <td><span className="sev" data-severity={pull.worst}>{pull.worst}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section aria-labelledby="security-findings-heading" className="security-findings">
              <h2 id="security-findings-heading">Open security findings</h2>
              <ul className="security-finding-list" aria-label="Open security findings">
                {report.findings.map((finding) => (
                  <li key={finding.id}>
                    <button
                      type="button"
                      className="security-finding"
                      aria-pressed={shown?.id === finding.id}
                      onClick={() => setSelectedId(finding.id)}
                    >
                      <span className="sev" data-severity={finding.severity}>{finding.severity}</span>
                      <span className="security-finding-title">{finding.title}</span>
                      <span className="mono security-finding-where">{finding.repository} #{finding.number}</span>
                    </button>
                  </li>
                ))}
              </ul>
              {shown && <FindingDetail finding={shown} onOpenReview={onOpenReview} />}
            </section>
          </div>
        </div>
      )}
    </section>
  );
}
