import { useCallback, useEffect, useState } from "react";

export type Page = "reviews" | "settings" | "setup";
export type ReviewTab = "overview" | "review" | "diff" | "tour" | "chat" | "live";

/**
 * Dashboard state kept in the URL search params:
 * - `?page=settings` for the settings page, `?page=setup` for the Setup page (reviews is the default and is omitted)
 * - `?review=<job id>` for the selected review
 * - `&tab=diff|tour|chat` for the review tab (review is the default and is omitted)
 * - `&file=<path>&line=<n>` for the file and line the full diff should open at
 */
export interface DashboardLocation {
  page: Page;
  review?: string;
  tab: ReviewTab;
  /** Only meaningful on the diff tab: the file the viewer opens and scrolls to. */
  file?: string;
  /** Only meaningful with `file`: the line (or the finding on it) to scroll to. */
  line?: number;
}

const tabs: ReviewTab[] = ["overview", "review", "diff", "tour", "chat", "live"];
const jobId = /^[\w-]{1,100}$/;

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

export function readLocation(search = window.location.search): DashboardLocation {
  const params = new URLSearchParams(search);
  if (params.get("page") === "settings") return { page: "settings", tab: "review" };
  if (params.get("page") === "setup") return { page: "setup", tab: "review" };
  const review = params.get("review") ?? "";
  const tab = params.get("tab") as ReviewTab | null;
  const selected = review && tab && tabs.includes(tab) ? tab : "review";
  const file = params.get("file") ?? "";
  const line = Number(params.get("line"));
  if (selected === "diff" && safeFilePath(file)) {
    return {
      page: "reviews",
      review: jobId.test(review) ? review : undefined,
      tab: selected,
      file,
      ...(Number.isInteger(line) && line > 0 && line <= 1_000_000 ? { line } : {}),
    };
  }
  return { page: "reviews", review: jobId.test(review) ? review : undefined, tab: selected };
}

export function locationSearch({ page, review, tab, file, line }: DashboardLocation): string {
  const params = new URLSearchParams();
  if (page === "settings" || page === "setup") params.set("page", page);
  else if (review) {
    params.set("review", review);
    if (tab !== "review") params.set("tab", tab);
    if (tab === "diff" && file) {
      params.set("file", file);
      if (line) params.set("line", String(line));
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
