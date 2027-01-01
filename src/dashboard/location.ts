import { useCallback, useEffect, useState } from "react";
import type { Severity } from "../review/severity.ts";

export type Page = "reviews" | "flowcheck" | "settings" | "setup" | "analytics" | "security" | "repositories";
export type FlowcheckTab = "attention" | "runs" | "environments" | "configuration" | "flows";
export type ReviewTab = "overview" | "review" | "diff" | "tour" | "chat" | "live" | "flowcheck";

/**
 * Dashboard state kept in the URL search params:
 * - `?page=flowcheck&tab=attention|runs|environments|configuration|flows&repo=owner/repo` for Flowcheck (configuration is the surface Settings tab; flows shows the flow chosen with `&flow=<id>`)
 * - `?page=analytics` for Analytics, `?page=security` for the Security Overview, `?page=settings` for settings, or `?page=setup` for Setup (reviews is the default)
 * - `?review=<job id>` for the selected review
 * - `&tab=diff|tour|chat|flowcheck` for the review tab (review is the default)
 * - `&file=<path>&line=<n>` for the file and line the full diff should open at
 * - Flowcheck review state may also include `flow`, `step` and `check`
 */
export interface DashboardLocation {
  page: Page;
  review?: string;
  tab: ReviewTab | FlowcheckTab;
  repo?: string;
  file?: string;
  line?: number;
  flow?: string;
  step?: string;
  check?: string;
}

const tabs: ReviewTab[] = ["overview", "review", "diff", "tour", "chat", "live", "flowcheck"];
const flowcheckTabs: FlowcheckTab[] = ["attention", "runs", "environments", "configuration", "flows"];
const jobId = /^[\w-]{1,100}$/;
const repositoryName = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const locationToken = /^[\w.-]{1,100}$/;

/**
 * A repository-relative path for a diff deep link. Git allows most characters in a
 * name (`[id]`, `(auth)`, spaces), so this only rejects what could escape the
 * repository or break the URL: a leading slash, a backslash, a `..` segment, a
 * control character, a NUL, or an absurd length.
 */
function safeFilePath(value: string) {
  if (!value || value.length > 400) return false;
  if (value.startsWith("/") || value.includes("\\")) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return !value.split("/").some((segment) => segment === "..");
}

function safeToken(value: string) {
  return locationToken.test(value);
}

export function readLocation(search = window.location.search): DashboardLocation {
  const params = new URLSearchParams(search);
  const page = params.get("page");
  if (page === "flowcheck") {
    const tab = params.get("tab");
    const repo = params.get("repo") ?? "";
    return {
      page,
      tab: flowcheckTabs.includes(tab as FlowcheckTab) ? tab as FlowcheckTab : "attention",
      ...(repositoryName.test(repo) ? { repo } : {}),
    };
  }
  if (page === "settings") return { page: "settings", tab: "review" };
  if (page === "setup") return { page: "setup", tab: "review" };
  if (page === "analytics") return { page: "analytics", tab: "review" };
  if (page === "security") return { page: "security", tab: "review" };
  if (page === "repositories") return { page: "repositories", tab: "review" };
  const review = params.get("review") ?? "";
  const tab = params.get("tab") as ReviewTab | null;
  const selected = review && tab && tabs.includes(tab) ? tab : "review";
  const file = params.get("file") ?? "";
  const line = Number(params.get("line"));
  const flow = params.get("flow") ?? "";
  const step = params.get("step") ?? "";
  const check = params.get("check") ?? "";
  if (selected === "diff" && safeFilePath(file)) {
    return {
      page: "reviews",
      review: jobId.test(review) ? review : undefined,
      tab: selected,
      file,
      ...(Number.isInteger(line) && line > 0 && line <= 1_000_000 ? { line } : {}),
    };
  }
  return {
    page: "reviews",
    review: jobId.test(review) ? review : undefined,
    tab: selected,
    ...(selected === "flowcheck" && safeToken(flow) ? { flow } : {}),
    ...(selected === "flowcheck" && safeToken(step) ? { step } : {}),
    ...(selected === "flowcheck" && safeToken(check) ? { check } : {}),
  };
}

export function locationSearch(location: DashboardLocation): string {
  const params = new URLSearchParams();
  if (location.page === "flowcheck") {
    params.set("page", "flowcheck");
    params.set("tab", flowcheckTabs.includes(location.tab as FlowcheckTab) ? location.tab : "attention");
    if (location.repo && repositoryName.test(location.repo)) params.set("repo", location.repo);
  } else if (location.page === "settings" || location.page === "setup" || location.page === "analytics" || location.page === "security" || location.page === "repositories") {
    params.set("page", location.page);
  } else if (location.review) {
    params.set("review", location.review);
    if (location.tab !== "review") params.set("tab", location.tab);
    if (location.tab === "diff" && location.file) {
      params.set("file", location.file);
      if (location.line) params.set("line", String(location.line));
    }
    if (location.tab === "flowcheck") {
      if (location.flow) params.set("flow", location.flow);
      if (location.step) params.set("step", location.step);
      if (location.check) params.set("check", location.check);
    }
  }
  const search = params.toString();
  return search ? `?${search}` : "";
}


/**
 * Keeps the location in React state and in the History API. `push` adds a
 * history entry (page and review changes), `replace` rewrites the current one
 * (tab changes, deep-linked files and the automatic selection), and back/forward
 * restore the state.
 */
export function useDashboardLocation() {
  const [location, setLocation] = useState(readLocation);

  useEffect(() => {
    const onPopState = () => setLocation(readLocation());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback((next: DashboardLocation, mode: "push" | "replace" = "push") => {
    const url = `${window.location.pathname}${locationSearch(next)}${window.location.hash}`;
    if (url !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history[mode === "push" ? "pushState" : "replaceState"](null, "", url);
    }
    setLocation(readLocation(locationSearch(next)));
  }, []);

  return [location, navigate] as const;
}

export type AnalyticsPeriod = "week" | "month" | "quarter" | "year" | "all" | "custom";
export const analyticsPeriods: AnalyticsPeriod[] = ["week", "month", "quarter", "year", "all", "custom"];

/**
 * Analytics filters. They live in the same URL as the page (`?page=analytics&period=...`), so a reload or a
 * shared link shows the same report. Repositories and authors are multi-select: one `repository` or `author`
 * key per name.
 */
export interface AnalyticsFilters {
  period: AnalyticsPeriod;
  from: string;
  to: string;
  repositories: string[];
  authors: string[];
  severity: "" | Severity;
  status: "" | "open" | "addressed";
  security: boolean;
}

export const defaultAnalyticsFilters: AnalyticsFilters = {
  period: "month",
  from: "",
  to: "",
  repositories: [],
  authors: [],
  severity: "",
  status: "",
  security: false,
};

const analyticsDate = /^\d{4}-\d{2}-\d{2}$/;

function namesOf(params: URLSearchParams, key: string): string[] {
  return [...new Set(params.getAll(key).map((name) => name.trim()).filter(Boolean))];
}

/** Reads the Analytics filters from search params; anything unrecognised falls back to the default. */
export function readAnalyticsFilters(search: string = window.location.search): AnalyticsFilters {
  const params = new URLSearchParams(search);
  const period = params.get("period") as AnalyticsPeriod | null;
  const severity = params.get("severity");
  const status = params.get("status");
  const date = (key: string) => {
    const value = params.get(key) ?? "";
    return analyticsDate.test(value) ? value : "";
  };
  return {
    period: period !== null && analyticsPeriods.includes(period) ? period : defaultAnalyticsFilters.period,
    from: date("from"),
    to: date("to"),
    repositories: namesOf(params, "repository"),
    authors: namesOf(params, "author"),
    severity: severity === "P0" || severity === "P1" || severity === "P2" ? severity : "",
    status: status === "open" || status === "addressed" ? status : "",
    security: params.get("security") === "1",
  };
}

/** The `?page=analytics...` search for the filters; custom dates are kept only for the custom period. */
export function analyticsSearch(filters: AnalyticsFilters): string {
  const params = new URLSearchParams({ page: "analytics", period: filters.period });
  if (filters.period === "custom") {
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
  }
  for (const repository of filters.repositories) params.append("repository", repository);
  for (const author of filters.authors) params.append("author", author);
  if (filters.severity) params.set("severity", filters.severity);
  if (filters.status) params.set("status", filters.status);
  if (filters.security) params.set("security", "1");
  return `?${params}`;
}
