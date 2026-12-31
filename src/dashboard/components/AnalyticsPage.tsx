import { useEffect, useId, useState } from "react";
import { errorMessage, request } from "../api";
import { analyticsPeriods, analyticsSearch, readAnalyticsFilters } from "../location.ts";
import type { AnalyticsFilters, AnalyticsPeriod } from "../location.ts";
import type { AnalyticsReport } from "../../worker/analytics-types.ts";
import type { Severity } from "../../review/severity.ts";
import "../analytics.css";

const periodLabels: Record<AnalyticsPeriod, string> = {
  week: "This week",
  month: "This month",
  quarter: "This quarter",
  year: "This year",
  all: "All time",
  custom: "Custom",
};

const severityChoices: Severity[] = ["P0", "P1", "P2"];
const severityLabels: Record<Severity, string> = {
  P0: "P0: must fix before merge (security, data loss, severe crash risk)",
  P1: "P1: real defect in changed code",
  P2: "P2: non-blocking quality feedback",
};

interface Choices {
  repositories: string[];
  authors: string[];
}

function dateText(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** The first day of a named period, counted from the local calendar; weeks start on Monday. */
function periodStart(period: Exclude<AnalyticsPeriod, "all" | "custom">, today: Date): Date {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (period === "week") start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  else if (period === "month") start.setDate(1);
  else if (period === "quarter") start.setMonth(Math.floor(start.getMonth() / 3) * 3, 1);
  else start.setMonth(0, 1);
  return start;
}

function rangeFor(filters: AnalyticsFilters, today: Date): { from?: string; to?: string } {
  if (filters.period === "all") return {};
  if (filters.period === "custom") return {
    ...(filters.from ? { from: filters.from } : {}),
    ...(filters.to ? { to: filters.to } : {}),
  };
  return { from: dateText(periodStart(filters.period, today)), to: dateText(today) };
}

/**
 * The query string for `GET /api/analytics`. Multi-select lists are joined with commas; GitHub names cannot
 * contain commas, so the worker can split them safely. Empty filters are omitted so the server applies no filter.
 */
function searchFor(filters: AnalyticsFilters, today: Date): string {
  const params = new URLSearchParams();
  const range = rangeFor(filters, today);
  if (filters.period === "all") params.set("all", "true");
  if (range.from) params.set("from", range.from);
  if (range.to) params.set("to", range.to);
  if (filters.repositories.length) params.set("repository", filters.repositories.join(","));
  if (filters.authors.length) params.set("author", filters.authors.join(","));
  if (filters.severity) params.set("severity", filters.severity);
  if (filters.status) params.set("status", filters.status);
  if (filters.security) params.set("security", "true");
  return params.toString();
}

/** A custom range whose start is after its end is refused before any request is made. */
function rangeProblem(filters: AnalyticsFilters): string {
  if (filters.period === "custom" && filters.from && filters.to && filters.from > filters.to) {
    return "The start date must be on or before the end date.";
  }
  return "";
}

function csvCell(value: string | number | boolean | null): string {
  const text = value === null ? "" : String(value);
  // A leading formula character would run as a formula in a spreadsheet, so it is neutralised.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function downloadFindings(report: AnalyticsReport) {
  const rows: Array<Array<string | number | boolean | null>> = [
    ["Repository", "Pull request", "Finding", "Severity", "Security", "Status", "File", "Line", "Author", "Date"],
    ...report.bugs.map((bug) => [
      bug.repository,
      bug.pullRequest,
      bug.title,
      bug.severity,
      bug.security,
      bug.status === "addressed" ? "Addressed" : "Open",
      bug.path,
      bug.line,
      bug.author,
      bug.createdAt,
    ]),
  ];
  const body = rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([body], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `opengreptile-findings-${report.from || "start"}-${report.to || "today"}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** A multi-select: a disclosure with one checkbox per name. The summary shows the current selection. */
function ChoiceFilter({ label, allText, choices, selected, onChange }: {
  label: string;
  allText: string;
  choices: string[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const names = [...new Set([...choices, ...selected])].sort();
  const summary = selected.length === 0 ? allText : selected.length === 1 ? selected[0] : `${selected.length} selected`;
  return (
    <details className="analytics-field analytics-multi">
      <summary>
        <span className="analytics-multi-label">{label}</span>
        <span className="mono">{summary}</span>
      </summary>
      <div className="analytics-multi-list" role="group" aria-label={label}>
        <button type="button" className="button analytics-multi-all" disabled={selected.length === 0} onClick={() => onChange([])}>{allText}</button>
        {names.map((name) => (
          <label key={name} className="analytics-check">
            <input
              type="checkbox"
              checked={selected.includes(name)}
              onChange={(event) => onChange(event.target.checked ? [...selected, name] : selected.filter((value) => value !== name))}
            />
            <span className="mono">{name}</span>
          </label>
        ))}
      </div>
    </details>
  );
}

function FindingsChart({ days }: { days: AnalyticsReport["days"] }) {
  const titleId = useId();
  const descId = useId();
  const width = 720;
  const height = 220;
  const top = 12;
  const bottom = 28;
  const plot = height - top - bottom;
  const totals = days.map((day) => day.findings.P0 + day.findings.P1 + day.findings.P2);
  const max = Math.max(1, ...totals);
  const slot = days.length ? width / days.length : width;
  const barWidth = Math.max(1, slot * 0.7);
  const all = totals.reduce((sum, value) => sum + value, 0);
  const first = days[0]?.date ?? "";
  const last = days[days.length - 1]?.date ?? "";
  // P2 sits at the bottom of each stack and P0 at the top, so the most severe finding is the easiest to see.
  const stacks: Severity[] = ["P2", "P1", "P0"];

  return (
    <div className="analytics-chart-wrap">
      <svg className="analytics-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby={titleId} aria-describedby={descId}>
        <title id={titleId}>Findings per day by severity</title>
        <desc id={descId}>{`${all} findings over ${days.length} days, from ${first} to ${last}. The table below gives the exact counts.`}</desc>
        {days.map((day, index) => {
          let y = height - bottom;
          return (
            <g key={day.date}>
              {stacks.map((severity) => {
                const count = day.findings[severity];
                if (!count) return null;
                const h = (count / max) * plot;
                y -= h;
                return (
                  <rect
                    key={severity}
                    className="analytics-bar"
                    data-severity={severity}
                    x={index * slot + (slot - barWidth) / 2}
                    y={y}
                    width={barWidth}
                    height={h}
                  >
                    <title>{`${day.date} ${severity}: ${count}`}</title>
                  </rect>
                );
              })}
            </g>
          );
        })}
        <line className="analytics-axis" x1="0" x2={width} y1={height - bottom} y2={height - bottom} />
        {days.length > 0 && <text className="analytics-axis-label" x="0" y={height - 8}>{first}</text>}
        {days.length > 1 && <text className="analytics-axis-label" x={width} y={height - 8} textAnchor="end">{last}</text>}
        <text className="analytics-axis-label" x="0" y={top - 2}>{`max ${max}`}</text>
      </svg>
      <ul className="analytics-legend" aria-label="Severity legend">
        {stacks.slice().reverse().map((severity) => (
          <li key={severity} data-severity={severity}><span className="analytics-swatch" aria-hidden="true" />{severityLabels[severity]}</li>
        ))}
      </ul>
      <details className="analytics-data">
        <summary>Chart data as a table</summary>
        {days.length === 0 ? <p className="subtle">No days in this range.</p> : (
          <div className="analytics-table-scroll">
            <table className="analytics-table">
              <caption className="sr-only">Findings per day by severity</caption>
              <thead>
                <tr><th scope="col">Date</th><th scope="col">Reviews</th><th scope="col">P0</th><th scope="col">P1</th><th scope="col">P2</th></tr>
              </thead>
              <tbody>
                {days.map((day) => (
                  <tr key={day.date}>
                    <td data-label="Date">{day.date}</td>
                    <td data-label="Reviews">{day.reviews}</td>
                    <td data-label="P0">{day.findings.P0}</td>
                    <td data-label="P1">{day.findings.P1}</td>
                    <td data-label="P2">{day.findings.P2}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
    </div>
  );
}

/** Daily addressed rate as a line, with the period's average as a dashed trend line. Days with nothing tracked are skipped. */
function AddressedChart({ days, average }: { days: AnalyticsReport["addressedDays"]; average: number | null }) {
  const titleId = useId();
  const descId = useId();
  const width = 720;
  const height = 220;
  const top = 12;
  const bottom = 28;
  const plot = height - top - bottom;
  const slot = days.length ? width / days.length : width;
  const yOf = (rate: number) => top + plot - rate * plot;
  const points = days.flatMap((day, index) => (day.tracked === 0 ? [] : [`${index * slot + slot / 2},${yOf(day.addressed / day.tracked)}`]));
  const first = days[0]?.date ?? "";
  const last = days[days.length - 1]?.date ?? "";
  const averageText = average === null ? "No data" : `${Math.round(average * 100)}%`;

  return (
    <div className="analytics-chart-wrap">
      <svg className="analytics-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby={titleId} aria-describedby={descId}>
        <title id={titleId}>Addressed rate over time</title>
        <desc id={descId}>{`Average addressed rate ${averageText} from ${first} to ${last}. The table below gives the exact counts.`}</desc>
        <line className="analytics-axis" x1="0" x2={width} y1={height - bottom} y2={height - bottom} />
        {points.length > 0 && <polyline className="analytics-rate-line" points={points.join(" ")} fill="none" />}
        {average !== null && (
          <line className="analytics-trend" x1="0" x2={width} y1={yOf(average)} y2={yOf(average)}>
            <title>{`Average ${averageText}`}</title>
          </line>
        )}
        {days.length > 0 && <text className="analytics-axis-label" x="0" y={height - 8}>{first}</text>}
        {days.length > 1 && <text className="analytics-axis-label" x={width} y={height - 8} textAnchor="end">{last}</text>}
        <text className="analytics-axis-label" x="0" y={top - 2}>100%</text>
      </svg>
      <details className="analytics-data">
        <summary>Chart data as a table</summary>
        {days.length === 0 ? <p className="subtle">No days in this range.</p> : (
          <div className="analytics-table-scroll">
            <table className="analytics-table">
              <caption className="sr-only">Addressed rate per day</caption>
              <thead>
                <tr><th scope="col">Date</th><th scope="col">Tracked</th><th scope="col">Addressed</th><th scope="col">Rate</th></tr>
              </thead>
              <tbody>
                {days.map((day) => (
                  <tr key={day.date}>
                    <td data-label="Date">{day.date}</td>
                    <td data-label="Tracked">{day.tracked}</td>
                    <td data-label="Addressed">{day.addressed}</td>
                    <td data-label="Rate">{day.tracked === 0 ? "No data" : `${Math.round((day.addressed / day.tracked) * 100)}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
    </div>
  );
}

function BugsTable({ bugs }: { bugs: AnalyticsReport["bugs"] }) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const shown = needle
    ? bugs.filter((bug) => [bug.repository, `#${bug.number}`, bug.title, bug.pullRequestTitle, bug.path, bug.author, bug.severity]
      .some((value) => value.toLowerCase().includes(needle)))
    : bugs;

  return (
    <section className="analytics-panel" aria-labelledby="analytics-findings-heading">
      <div className="analytics-panel-head">
        <h2 id="analytics-findings-heading">Findings</h2>
        <span className="subtle">{shown.length} of {bugs.length} shown</span>
      </div>
      <label className="analytics-field analytics-search">
        <span>Search findings</span>
        <input type="search" value={search} placeholder="Finding, repository, pull request, file or author" onChange={(event) => setSearch(event.target.value)} />
      </label>
      {bugs.length === 0 ? <p className="subtle">No findings in this period.</p> : shown.length === 0 ? <p className="subtle">No findings match “{search.trim()}”.</p> : (
        <div className="analytics-table-scroll">
          <table className="analytics-table analytics-findings">
            <caption className="sr-only">Findings in the selected period</caption>
            <thead>
              <tr><th scope="col">Finding</th><th scope="col">Severity</th><th scope="col">Pull request</th><th scope="col">Status</th><th scope="col">Date</th></tr>
            </thead>
            <tbody>
              {shown.map((bug, index) => (
                <tr key={`${index}:${bug.repository}#${bug.number}:${bug.path}:${bug.line}`}>
                  <td data-label="Finding">
                    <span className="analytics-finding-title">{bug.title}</span>
                    <span className="mono subtle analytics-finding-path">{bug.path}:{bug.line}</span>
                  </td>
                  <td data-label="Severity">
                    <span className="sev" data-severity={bug.severity}>{bug.severity}</span>
                    {bug.security && <span className="analytics-security">Security</span>}
                  </td>
                  <td data-label="Pull request">
                    {bug.pullRequest ? (
                      <a className="mono" href={bug.pullRequest} target="_blank" rel="noreferrer">{bug.repository} #{bug.number}</a>
                    ) : (
                      <span className="subtle">No pull request</span>
                    )}
                    {bug.pullRequestTitle && <span className="analytics-finding-path subtle">{bug.pullRequestTitle}</span>}
                  </td>
                  <td data-label="Status"><span data-status={bug.status}>{bug.status === "addressed" ? "Addressed" : "Open"}</span></td>
                  <td data-label="Date"><time dateTime={bug.createdAt}>{bug.createdAt.slice(0, 10)}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

type AnalyticsTab = "reviews" | "bugs";
const tabKeys: AnalyticsTab[] = ["reviews", "bugs"];
const tabLabels: Record<AnalyticsTab, string> = { reviews: "PR Reviews", bugs: "Bugs Caught" };

type PullMetric = "pulls" | "reviews" | "reviewsPerPull" | "medianComments" | "meanComments";
const pullMetricKeys: PullMetric[] = ["pulls", "reviews", "reviewsPerPull", "medianComments", "meanComments"];
const pullMetricLabels: Record<PullMetric, string> = {
  pulls: "PRs reviewed",
  reviews: "Total reviews",
  reviewsPerPull: "Avg reviews / PR",
  medianComments: "Median comments / PR",
  meanComments: "Mean comments / PR",
};

type PullDay = AnalyticsReport["activity"]["days"][number];

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** One metric for one day; null when the day has no pull requests to measure. */
function pullValue(metric: PullMetric, day: PullDay): number | null {
  switch (metric) {
    case "pulls": return day.pullRequests;
    case "reviews": return day.reviews;
    case "reviewsPerPull": return day.pullRequests === 0 ? null : day.reviews / day.pullRequests;
    case "medianComments": return median(day.comments);
    case "meanComments": return day.comments.length === 0 ? null : day.comments.reduce((sum, value) => sum + value, 0) / day.comments.length;
  }
}

function PullsChart({ days, metric }: { days: PullDay[]; metric: PullMetric }) {
  const titleId = useId();
  const descId = useId();
  const width = 720;
  const height = 200;
  const bottom = 24;
  const values = days.map((day) => pullValue(metric, day));
  const max = Math.max(1, ...values.map((value) => value ?? 0));
  const slot = width / Math.max(days.length, 1);
  const label = pullMetricLabels[metric];
  return (
    <div className="analytics-chart-wrap">
      <svg className="analytics-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby={`${titleId} ${descId}`}>
        <title id={titleId}>{label} per day</title>
        <desc id={descId}>{`${label} for each day in the selected period. The table below gives the exact values.`}</desc>
        <line className="analytics-axis" x1="0" x2={width} y1={height - bottom} y2={height - bottom} />
        {days.map((day, index) => {
          const value = values[index];
          if (value === null || value === undefined) return null;
          const barHeight = ((height - bottom) * value) / max;
          return (
            <rect
              key={day.date}
              className="analytics-pull-bar"
              x={index * slot + slot * 0.15}
              y={height - bottom - barHeight}
              width={slot * 0.7}
              height={barHeight}
              data-value={value}
            />
          );
        })}
      </svg>
      <details className="analytics-data">
        <summary>Chart data as a table</summary>
        <div className="analytics-table-scroll">
          <table className="analytics-table">
            <caption className="sr-only">{label} per day</caption>
            <thead><tr><th scope="col">Date</th><th scope="col">{label}</th></tr></thead>
            <tbody>
              {days.map((day, index) => {
                const value = values[index];
                return (
                  <tr key={day.date}>
                    <td data-label="Date">{day.date}</td>
                    <td data-label={label}>{value === null || value === undefined ? "No data" : metric === "pulls" || metric === "reviews" ? value : value.toFixed(1)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

function PullRequestsPanel({ activity, repositories, metric, onMetric }: { activity: AnalyticsReport["activity"]; repositories: AnalyticsReport["repositories"]; metric: PullMetric; onMetric: (metric: PullMetric) => void }) {
  const metricId = useId();
  const commentMetric = metric === "medianComments" || metric === "meanComments";
  const topRepositories = [...repositories].sort((a, b) => b.reviews - a.reviews || a.repository.localeCompare(b.repository));
  return (
    <section className="analytics-panel" aria-labelledby="analytics-pulls-heading">
      <div className="analytics-panel-head">
        <h2 id="analytics-pulls-heading">PRs reviewed</h2>
        <label className="analytics-field" htmlFor={metricId}>
          <span>Metric</span>
          <select id={metricId} value={metric} onChange={(event) => onMetric(event.target.value as PullMetric)}>
            {pullMetricKeys.map((key) => <option key={key} value={key}>{pullMetricLabels[key]}</option>)}
          </select>
        </label>
      </div>
      <PullsChart days={activity.days} metric={metric} />
      {commentMetric ? (
        <section aria-labelledby="analytics-comments-heading">
          <h3 id="analytics-comments-heading">PRs With Most Comments</h3>
          {activity.pullRequests.length === 0 ? <p className="subtle">No pull requests in this period.</p> : (
            <div className="analytics-table-scroll">
              <table className="analytics-table">
                <caption className="sr-only">Pull requests ranked by comments</caption>
                <thead><tr><th scope="col">Pull request</th><th scope="col">Reviews</th><th scope="col">Comments</th></tr></thead>
                <tbody>
                  {activity.pullRequests.map((row) => (
                    <tr key={`${row.repository}#${row.number}`}>
                      <td data-label="Pull request"><span className="mono">{row.repository} #{row.number}</span> {row.title}</td>
                      <td data-label="Reviews">{row.reviews}</td>
                      <td data-label="Comments">{row.comments}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <section aria-labelledby="analytics-top-repos-heading">
          <h3 id="analytics-top-repos-heading">Top Repos by Review Count</h3>
          {topRepositories.length === 0 ? <p className="subtle">No repositories in this period.</p> : (
            <div className="analytics-table-scroll">
              <table className="analytics-table">
                <caption className="sr-only">Repositories ranked by review count</caption>
                <thead><tr><th scope="col">Repository</th><th scope="col">Reviews</th></tr></thead>
                <tbody>
                  {topRepositories.map((row) => (
                    <tr key={row.repository}>
                      <td data-label="Repository"><span className="mono">{row.repository}</span></td>
                      <td data-label="Reviews">{row.reviews}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </section>
  );
}

/** Thumbs on review comments: upvote and downvote totals, the share of votes that were upvotes, and the most upvoted comments. */
function ReactionsPanel({ reactions }: { reactions: AnalyticsReport["reactions"] }) {
  const total = reactions.upvotes + reactions.downvotes;
  const upShare = total === 0 ? 0 : (reactions.upvotes / total) * 100;
  return (
    <section className="analytics-panel" aria-labelledby="analytics-reactions-heading">
      <div className="analytics-panel-head"><h2 id="analytics-reactions-heading">Comment reactions</h2></div>
      <dl className="analytics-metrics">
        <div className="analytics-metric"><dt>Upvotes</dt><dd>{reactions.upvotes}</dd></div>
        <div className="analytics-metric"><dt>Downvotes</dt><dd>{reactions.downvotes}</dd></div>
        <div className="analytics-metric"><dt>Upvote ratio</dt><dd>{reactions.ratio === null ? "No data" : `${Math.round(reactions.ratio * 100)}%`}</dd></div>
      </dl>
      {total === 0 ? <p className="subtle">No thumbs on review comments yet.</p> : (
        <div className="analytics-reaction-bar" role="img" aria-label={`${reactions.upvotes} upvotes and ${reactions.downvotes} downvotes`}>
          <span className="analytics-reaction-up" style={{ width: `${upShare}%` }} />
          <span className="analytics-reaction-down" style={{ width: `${100 - upShare}%` }} />
        </div>
      )}
      <div className="analytics-panel-head"><h3 id="analytics-leaderboard-heading">Most upvoted comments</h3></div>
      {reactions.mostUpvoted.length === 0 ? <p className="subtle">No upvoted comments yet.</p> : (
        <div className="analytics-table-scroll">
          <table className="analytics-table">
            <caption className="sr-only">Review comments ranked by upvotes</caption>
            <thead><tr><th scope="col">Comment</th><th scope="col">File</th><th scope="col">Up</th><th scope="col">Down</th></tr></thead>
            <tbody>
              {reactions.mostUpvoted.map((row) => (
                <tr key={row.url}>
                  <td data-label="Comment">{row.title}</td>
                  <td data-label="File"><span className="mono">{row.path}</span></td>
                  <td data-label="Up">{row.up}</td>
                  <td data-label="Down">{row.down}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function BugStats({ bugs }: { bugs: AnalyticsReport["bugs"] }) {
  const cards: Array<[string, number]> = [
    ["All bugs", bugs.length],
    ["Security issues", bugs.filter((bug) => bug.security).length],
    ["P0", bugs.filter((bug) => bug.severity === "P0").length],
    ["P1", bugs.filter((bug) => bug.severity === "P1").length],
    ["P2", bugs.filter((bug) => bug.severity === "P2").length],
  ];
  return (
    <dl className="analytics-metrics">
      {cards.map(([label, value]) => (
        <div className="analytics-metric" key={label}><dt>{label}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  );
}

/**
 * Analytics over the reviews the worker has stored. Filters live in the URL (`?page=analytics&...`) so a reload or a
 * shared link restores them, and are sent as the query string of `GET /api/analytics`.
 */
export function AnalyticsPage() {
  const ids = {
    period: useId(),
    from: useId(),
    to: useId(),
    severity: useId(),
    status: useId(),
    security: useId(),
  };
  const [filters, setFilters] = useState<AnalyticsFilters>(() => readAnalyticsFilters());
  const [choices, setChoices] = useState<Choices>({ repositories: [], authors: [] });
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; report?: AnalyticsReport; error?: string }>();
  const [tab, setTab] = useState<AnalyticsTab>("reviews");
  // Held here because the panel unmounts while a new report loads.
  const [pullMetric, setPullMetric] = useState<PullMetric>("pulls");
  const tabsId = useId();

  const update = (patch: Partial<AnalyticsFilters>) => setFilters((current) => ({ ...current, ...patch }));
  const query = searchFor(filters, new Date());
  const problem = rangeProblem(filters);
  const current = result?.key === query ? result : undefined;
  const report = current?.report;
  const loading = !problem && !current;

  // The filters are kept in the URL, so a reload or a shared link shows the same report.
  useEffect(() => {
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${analyticsSearch(filters)}${window.location.hash}`);
  }, [filters]);

  useEffect(() => {
    if (problem) return;
    const controller = new AbortController();
    request<AnalyticsReport>(`/api/analytics?${query}`, { signal: controller.signal })
      .then((next) => {
        setResult({ key: query, report: next });
        // The choices come from all data, so they are kept when a later filter narrows the report.
        setChoices((previous) => ({
          repositories: [...new Set([...previous.repositories, ...next.options.repositories])].sort(),
          authors: [...new Set([...previous.authors, ...next.options.authors])].sort(),
        }));
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setResult({ key: query, error: errorMessage(reason) });
      });
    return () => controller.abort();
  }, [query, problem, attempt]);

  const retry = () => {
    setResult(undefined);
    setAttempt((count) => count + 1);
  };

  const empty = report !== undefined && report.summary.reviews === 0 && report.summary.findings === 0;
  const reposWithBugs = report ? new Set(report.bugs.map((bug) => bug.repository)).size : 0;

  return (
    <section className="analytics-page" aria-label="Analytics">
      <form className="analytics-filters" aria-label="Analytics filters" onSubmit={(event) => event.preventDefault()}>
        <label className="analytics-field" htmlFor={ids.period}>
          <span>Time period</span>
          <select id={ids.period} value={filters.period} onChange={(event) => update({ period: event.target.value as AnalyticsPeriod })}>
            {analyticsPeriods.map((period) => <option key={period} value={period}>{periodLabels[period]}</option>)}
          </select>
        </label>
        {filters.period === "custom" && (
          <>
            <label className="analytics-field" htmlFor={ids.from}>
              <span>From</span>
              <input id={ids.from} type="date" value={filters.from} max={filters.to || undefined} onChange={(event) => update({ from: event.target.value })} />
            </label>
            <label className="analytics-field" htmlFor={ids.to}>
              <span>To</span>
              <input id={ids.to} type="date" value={filters.to} min={filters.from || undefined} onChange={(event) => update({ to: event.target.value })} />
            </label>
          </>
        )}
        <ChoiceFilter
          label="Repository"
          allText="All repositories"
          choices={choices.repositories}
          selected={filters.repositories}
          onChange={(repositories) => update({ repositories })}
        />
        <ChoiceFilter
          label="Author"
          allText="All authors"
          choices={choices.authors}
          selected={filters.authors}
          onChange={(authors) => update({ authors })}
        />
        <label className="analytics-field" htmlFor={ids.severity}>
          <span>Severity</span>
          <select id={ids.severity} value={filters.severity} onChange={(event) => update({ severity: event.target.value as "" | Severity })}>
            <option value="">All Severity</option>
            {severityChoices.map((severity) => <option key={severity} value={severity}>{severity}</option>)}
          </select>
        </label>
        <label className="analytics-field" htmlFor={ids.status}>
          <span>Status</span>
          <select id={ids.status} value={filters.status} onChange={(event) => update({ status: event.target.value as "" | "open" | "addressed" })}>
            <option value="">All statuses</option>
            <option value="open">Open</option>
            <option value="addressed">Addressed</option>
          </select>
        </label>
        <label className="analytics-field analytics-check" htmlFor={ids.security}>
          <input id={ids.security} type="checkbox" checked={filters.security} onChange={(event) => update({ security: event.target.checked })} />
          <span>Security only</span>
        </label>
        <button type="button" className="button analytics-export" disabled={!report} onClick={() => report && downloadFindings(report)}>Export CSV</button>
      </form>

      {problem && <p className="message error-message" role="alert">{problem}</p>}
      {!problem && current?.error && (
        <div className="message error-message analytics-error" role="alert">
          <span>Analytics could not load: {current.error}</span>
          <button type="button" className="button" onClick={retry}>Try again</button>
        </div>
      )}
      {loading && (
        <div className="analytics-loading" role="status" aria-live="polite">
          <span className="skeleton" aria-hidden="true" />
          <span>Loading analytics…</span>
        </div>
      )}

      {report && (
        <>
          <dl className="analytics-metrics">
            <div className="analytics-metric"><dt>PRs reviewed</dt><dd>{report.summary.pullRequests}</dd></div>
            <div className="analytics-metric"><dt>Total PRs</dt><dd>{report.activity.mergedPullRequests}</dd></div>
            <div className="analytics-metric"><dt>Total reviews</dt><dd>{report.summary.reviews}</dd></div>
            <div className="analytics-metric"><dt>Findings</dt><dd>{report.summary.findings}</dd></div>
            <div className="analytics-metric"><dt>Repositories with bugs</dt><dd>{reposWithBugs}</dd></div>
            <div className="analytics-metric"><dt>Addressed rate</dt><dd>{report.summary.addressedRate === null ? "No data" : `${Math.round(report.summary.addressedRate * 100)}%`}</dd></div>
          </dl>

          <div className="analytics-tabs" role="tablist" aria-label="Analytics views">
            {tabKeys.map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                id={`${tabsId}-${key}`}
                aria-selected={tab === key}
                aria-controls={`${tabsId}-${key}-panel`}
                className="analytics-tab"
                onClick={() => setTab(key)}
              >
                {tabLabels[key]}
              </button>
            ))}
          </div>

          {empty ? (
            <p className="analytics-empty subtle">No reviews or findings in this period. Change the filters to see other activity.</p>
          ) : tab === "reviews" ? (
            <div role="tabpanel" id={`${tabsId}-reviews-panel`} aria-labelledby={`${tabsId}-reviews`} className="analytics-tabpanel">
              <PullRequestsPanel activity={report.activity} repositories={report.repositories} metric={pullMetric} onMetric={setPullMetric} />

              <section className="analytics-panel" aria-labelledby="analytics-addressed-heading">
                <div className="analytics-panel-head"><h2 id="analytics-addressed-heading">Addressed rate over time</h2></div>
                <AddressedChart days={report.addressedDays} average={report.summary.addressedRate} />
              </section>

              <ReactionsPanel reactions={report.reactions} />

              <div className="analytics-rankings">
                <section className="analytics-panel" aria-labelledby="analytics-repositories-heading">
                  <div className="analytics-panel-head">
                    <h2 id="analytics-repositories-heading">Repos with most bugs</h2>
                    <button type="button" className="button" onClick={() => setTab("bugs")}>See all bugs caught</button>
                  </div>
                  {report.repositories.length === 0 ? <p className="subtle">No repositories in this period.</p> : (
                    <div className="analytics-table-scroll">
                      <table className="analytics-table">
                        <caption className="sr-only">Repositories ranked by findings</caption>
                        <thead><tr><th scope="col">Repository</th><th scope="col">Reviews</th><th scope="col">Findings</th></tr></thead>
                        <tbody>
                          {report.repositories.map((row) => (
                            <tr key={row.repository}>
                              <td data-label="Repository"><span className="mono">{row.repository}</span></td>
                              <td data-label="Reviews">{row.reviews}</td>
                              <td data-label="Findings">{row.findings}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                <section className="analytics-panel" aria-labelledby="analytics-addressed-repos-heading">
                  <div className="analytics-panel-head"><h2 id="analytics-addressed-repos-heading">Top repos by addressed rate</h2></div>
                  {report.addressedRepositories.length === 0 ? <p className="subtle">No tracked findings in this period.</p> : (
                    <div className="analytics-table-scroll">
                      <table className="analytics-table">
                        <caption className="sr-only">Repositories ranked by addressed rate</caption>
                        <thead><tr><th scope="col">Repository</th><th scope="col">Tracked</th><th scope="col">Addressed</th><th scope="col">Rate</th></tr></thead>
                        <tbody>
                          {report.addressedRepositories.map((row) => (
                            <tr key={row.repository}>
                              <td data-label="Repository"><span className="mono">{row.repository}</span></td>
                              <td data-label="Tracked">{row.tracked}</td>
                              <td data-label="Addressed">{row.addressed}</td>
                              <td data-label="Rate">{Math.round(row.rate * 100)}%</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                <section className="analytics-panel" aria-labelledby="analytics-contributors-heading">
                  <div className="analytics-panel-head"><h2 id="analytics-contributors-heading">Top contributors</h2></div>
                  {report.contributors.length === 0 ? <p className="subtle">No merged pull requests in this period.</p> : (
                    <div className="analytics-table-scroll">
                      <table className="analytics-table">
                        <caption className="sr-only">Contributors ranked by pull requests</caption>
                        <thead><tr><th scope="col">Author</th><th scope="col">Merged pull requests</th><th scope="col">Repositories shipped to</th></tr></thead>
                        <tbody>
                          {report.contributors.map((row) => {
                            const most = Math.max(...report.contributors.map((item) => item.pullRequests));
                            return (
                              <tr key={row.author}>
                                <td data-label="Author">{row.author}</td>
                                <td data-label="Merged pull requests">
                                  {row.pullRequests}
                                  <svg className="analytics-bars" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
                                    <rect x="0" y="0" width={(row.pullRequests / most) * 100} height="6" />
                                  </svg>
                                </td>
                                <td data-label="Repositories shipped to"><span className="mono">{row.repositories.join(", ")}</span></td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </div>
            </div>
          ) : (
            <div role="tabpanel" id={`${tabsId}-bugs-panel`} aria-labelledby={`${tabsId}-bugs`} className="analytics-tabpanel">
              <BugStats bugs={report.bugs} />

              <section className="analytics-panel" aria-labelledby="analytics-chart-heading">
                <div className="analytics-panel-head"><h2 id="analytics-chart-heading">Findings over time</h2></div>
                <FindingsChart days={report.days} />
              </section>

              <BugsTable bugs={report.bugs} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
