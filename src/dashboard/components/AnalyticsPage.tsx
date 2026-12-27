import { useEffect, useId, useState } from "react";
import { errorMessage, request } from "../api";
import type { AnalyticsReport } from "../../worker/analytics-types.ts";
import type { Severity } from "../../review/severity.ts";
import "../analytics.css";

type Period = "week" | "month" | "quarter" | "year" | "all" | "custom";

const periods: Array<{ id: Period; label: string }> = [
  { id: "week", label: "This week" },
  { id: "month", label: "This month" },
  { id: "quarter", label: "This quarter" },
  { id: "year", label: "This year" },
  { id: "all", label: "All time" },
  { id: "custom", label: "Custom" },
];

const severityChoices: Severity[] = ["P0", "P1", "P2"];
const severityLabels: Record<Severity, string> = {
  P0: "P0: must fix before merge",
  P1: "P1: real defect in changed code",
  P2: "P2: non-blocking quality feedback",
};

interface Filters {
  period: Period;
  from: string;
  to: string;
  repository: string;
  author: string;
  severity: "" | Severity;
}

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
function periodStart(period: Exclude<Period, "all" | "custom">, today: Date): Date {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (period === "week") start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  else if (period === "month") start.setDate(1);
  else if (period === "quarter") start.setMonth(Math.floor(start.getMonth() / 3) * 3, 1);
  else start.setMonth(0, 1);
  return start;
}

function rangeFor(filters: Filters, today: Date): { from?: string; to?: string } {
  if (filters.period === "all") return {};
  if (filters.period === "custom") return {
    ...(filters.from ? { from: filters.from } : {}),
    ...(filters.to ? { to: filters.to } : {}),
  };
  return { from: dateText(periodStart(filters.period, today)), to: dateText(today) };
}

/** The query string for `GET /api/analytics`; empty filters are omitted so the server applies no filter. */
function searchFor(filters: Filters, today: Date): string {
  const params = new URLSearchParams();
  const range = rangeFor(filters, today);
  if (range.from) params.set("from", range.from);
  if (range.to) params.set("to", range.to);
  if (filters.repository) params.set("repository", filters.repository);
  if (filters.author) params.set("author", filters.author);
  if (filters.severity) params.set("severity", filters.severity);
  return params.toString();
}

/** A custom range whose start is after its end is refused before any request is made. */
function rangeProblem(filters: Filters): string {
  if (filters.period === "custom" && filters.from && filters.to && filters.from > filters.to) {
    return "The start date must be on or before the end date.";
  }
  return "";
}

function csvCell(value: string | number): string {
  const text = String(value);
  // A leading formula character would run as a formula in a spreadsheet, so it is neutralised.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function downloadFindings(report: AnalyticsReport) {
  const rows: Array<Array<string | number>> = [
    ["Repository", "Pull request", "Path", "Line", "Severity", "Title", "Author", "Created"],
    ...report.findings.map((finding) => [finding.repository, finding.number, finding.path, finding.line, finding.severity, finding.title, finding.author, finding.createdAt]),
  ];
  const body = rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([body], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `opengreptile-findings-${report.from || "start"}-${report.to || "today"}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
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

function FindingsTable({ findings }: { findings: AnalyticsReport["findings"] }) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const shown = needle
    ? findings.filter((finding) => [finding.repository, `#${finding.number}`, finding.title, finding.path, finding.author, finding.severity]
      .some((value) => value.toLowerCase().includes(needle)))
    : findings;

  return (
    <section className="analytics-panel" aria-labelledby="analytics-findings-heading">
      <div className="analytics-panel-head">
        <h2 id="analytics-findings-heading">Findings</h2>
        <span className="subtle">{shown.length} of {findings.length} shown</span>
      </div>
      <label className="analytics-field analytics-search">
        <span>Search findings</span>
        <input type="search" value={search} placeholder="Title, repository, file, author or severity" onChange={(event) => setSearch(event.target.value)} />
      </label>
      {findings.length === 0 ? <p className="subtle">No findings in this period.</p> : shown.length === 0 ? <p className="subtle">No findings match “{search.trim()}”.</p> : (
        <div className="analytics-table-scroll">
          <table className="analytics-table analytics-findings">
            <caption className="sr-only">Findings in the selected period</caption>
            <thead>
              <tr><th scope="col">Finding</th><th scope="col">Severity</th><th scope="col">Pull request</th><th scope="col">Author</th><th scope="col">Date</th></tr>
            </thead>
            <tbody>
              {shown.map((finding) => (
                <tr key={`${finding.repository}#${finding.number}:${finding.path}:${finding.line}:${finding.title}`}>
                  <td data-label="Finding">
                    <span className="analytics-finding-title">{finding.title}</span>
                    <span className="mono subtle analytics-finding-path">{finding.path}:{finding.line}</span>
                  </td>
                  <td data-label="Severity"><span className="sev" data-severity={finding.severity}>{finding.severity}</span></td>
                  <td data-label="Pull request"><span className="mono">{finding.repository} #{finding.number}</span></td>
                  <td data-label="Author">{finding.author}</td>
                  <td data-label="Date"><time dateTime={finding.createdAt}>{finding.createdAt.slice(0, 10)}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/**
 * Analytics over the reviews the worker has stored. Filters live in component state and are sent as the query string of `GET /api/analytics`.
 */
export function AnalyticsPage() {
  const ids = {
    period: useId(),
    from: useId(),
    to: useId(),
    repository: useId(),
    author: useId(),
    severity: useId(),
  };
  const [filters, setFilters] = useState<Filters>({ period: "month", from: "", to: "", repository: "", author: "", severity: "" });
  const [choices, setChoices] = useState<Choices>({ repositories: [], authors: [] });
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; report?: AnalyticsReport; error?: string }>();

  const update = (patch: Partial<Filters>) => setFilters((current) => ({ ...current, ...patch }));
  const query = searchFor(filters, new Date());
  const problem = rangeProblem(filters);
  const current = result?.key === query ? result : undefined;
  const report = current?.report;
  const loading = !problem && !current;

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

  return (
    <section className="analytics-page" aria-label="Analytics">
      <form className="analytics-filters" aria-label="Analytics filters" onSubmit={(event) => event.preventDefault()}>
        <label className="analytics-field" htmlFor={ids.period}>
          <span>Time period</span>
          <select id={ids.period} value={filters.period} onChange={(event) => update({ period: event.target.value as Period })}>
            {periods.map((period) => <option key={period.id} value={period.id}>{period.label}</option>)}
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
        <label className="analytics-field" htmlFor={ids.repository}>
          <span>Repository</span>
          <select id={ids.repository} value={filters.repository} onChange={(event) => update({ repository: event.target.value })}>
            <option value="">All repositories</option>
            {choices.repositories.map((repository) => <option key={repository} value={repository}>{repository}</option>)}
          </select>
        </label>
        <label className="analytics-field" htmlFor={ids.author}>
          <span>Author</span>
          <select id={ids.author} value={filters.author} onChange={(event) => update({ author: event.target.value })}>
            <option value="">All authors</option>
            {choices.authors.map((author) => <option key={author} value={author}>{author}</option>)}
          </select>
        </label>
        <label className="analytics-field" htmlFor={ids.severity}>
          <span>Severity</span>
          <select id={ids.severity} value={filters.severity} onChange={(event) => update({ severity: event.target.value as "" | Severity })}>
            <option value="">All severity</option>
            {severityChoices.map((severity) => <option key={severity} value={severity}>{severity}</option>)}
          </select>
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
            <div className="analytics-metric"><dt>Pull requests</dt><dd>{report.summary.pullRequests}</dd></div>
            <div className="analytics-metric"><dt>Reviews</dt><dd>{report.summary.reviews}</dd></div>
            <div className="analytics-metric"><dt>Findings</dt><dd>{report.summary.findings}</dd></div>
            <div className="analytics-metric"><dt>Repositories</dt><dd>{report.summary.repositories}</dd></div>
            <div className="analytics-metric"><dt>Addressed rate</dt><dd>{report.summary.addressedRate === null ? "No data" : `${Math.round(report.summary.addressedRate)}%`}</dd></div>
          </dl>

          {empty ? (
            <p className="analytics-empty subtle">No reviews or findings in this period. Change the filters to see other activity.</p>
          ) : (
            <>
              <section className="analytics-panel" aria-labelledby="analytics-chart-heading">
                <div className="analytics-panel-head"><h2 id="analytics-chart-heading">Findings over time</h2></div>
                <FindingsChart days={report.days} />
              </section>

              <div className="analytics-rankings">
                <section className="analytics-panel" aria-labelledby="analytics-repositories-heading">
                  <div className="analytics-panel-head"><h2 id="analytics-repositories-heading">Repositories</h2></div>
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

                <section className="analytics-panel" aria-labelledby="analytics-contributors-heading">
                  <div className="analytics-panel-head"><h2 id="analytics-contributors-heading">Contributors</h2></div>
                  {report.contributors.length === 0 ? <p className="subtle">No contributors in this period.</p> : (
                    <div className="analytics-table-scroll">
                      <table className="analytics-table">
                        <caption className="sr-only">Contributors ranked by pull requests</caption>
                        <thead><tr><th scope="col">Author</th><th scope="col">Pull requests</th><th scope="col">Repositories</th></tr></thead>
                        <tbody>
                          {report.contributors.map((row) => (
                            <tr key={row.author}>
                              <td data-label="Author">{row.author}</td>
                              <td data-label="Pull requests">{row.pullRequests}</td>
                              <td data-label="Repositories"><span className="mono">{row.repositories.join(", ")}</span></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </div>

              <FindingsTable findings={report.findings} />
            </>
          )}
        </>
      )}
    </section>
  );
}
