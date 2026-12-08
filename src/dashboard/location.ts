import { useCallback, useEffect, useState } from "react";

export type Page = "reviews" | "settings";
export type ReviewTab = "review" | "tour" | "chat";

/**
 * Dashboard state kept in the URL search params:
 * - `?page=settings` for the settings page (reviews is the default and is omitted)
 * - `?review=<job id>` for the selected review
 * - `&tab=tour|chat` for the review tab (review is the default and is omitted)
 */
export interface DashboardLocation {
  page: Page;
  review?: string;
  tab: ReviewTab;
}

const tabs: ReviewTab[] = ["review", "tour", "chat"];
const jobId = /^[\w-]{1,100}$/;

export function readLocation(search = window.location.search): DashboardLocation {
  const params = new URLSearchParams(search);
  if (params.get("page") === "settings") return { page: "settings", tab: "review" };
  const review = params.get("review") ?? "";
  const tab = params.get("tab") as ReviewTab | null;
  return {
    page: "reviews",
    review: jobId.test(review) ? review : undefined,
    tab: review && tab && tabs.includes(tab) ? tab : "review",
  };
}

export function locationSearch({ page, review, tab }: DashboardLocation): string {
  const params = new URLSearchParams();
  if (page === "settings") params.set("page", "settings");
  else if (review) {
    params.set("review", review);
    if (tab !== "review") params.set("tab", tab);
  }
  const search = params.toString();
  return search ? `?${search}` : "";
}

/**
 * Keeps the location in React state and in the History API. `push` adds a
 * history entry (page and review changes), `replace` rewrites the current one
 * (tab changes and automatic selection), and back/forward restore the state.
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
