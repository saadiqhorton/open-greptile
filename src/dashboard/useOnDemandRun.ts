import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "./api";
import { getFlowcheckRun, startOnDemandRun } from "./flowcheck-api";
import type { FlowcheckRun } from "../flowcheck/types";

const POLL_MS = 1000;
/** Consecutive failed status reads before the run is given up on. */
const MAX_POLL_FAILURES = 5;
const LOST_CONTACT = "Lost contact with the run. Check Previous runs.";

/** The Flowcheck client reports a rejected status read as "Flowcheck request failed (HTTP 401)." */
function isAuthFailure(reason: unknown): boolean {
  return reason instanceof Error && /\(HTTP 401\)/.test(reason.message);
}

export interface OnDemandRunState {
  /** idle: nothing started. starting: the request is in flight. running: the run has an id and is not finished. finished: it ended, see `run`. */
  phase: "idle" | "starting" | "running" | "finished";
  /** The flow ids this run covers. Empty when it covers every saved flow. */
  flowIds: string[];
  run?: FlowcheckRun;
  error?: string;
}

/**
 * Starts a run of saved flows on the default branch and follows it until it ends. One run at a time
 * per repository: `start` does nothing while a run is starting or running. `onFinished` fires once
 * with the ended run, so a list can reload.
 */
export function useOnDemandRun(owner: string, repo: string, onFinished?: (run: FlowcheckRun) => void) {
  const [state, setState] = useState<OnDemandRunState>({ phase: "idle", flowIds: [] });
  const busy = useRef(false);
  // Each start takes a token. Changing repository or unmounting bumps it, so a stale start or poll
  // loop stops before it sets state, clears the busy flag or calls onFinished.
  const token = useRef(0);
  const finished = useRef(onFinished);
  finished.current = onFinished;

  useEffect(() => {
    return () => {
      token.current += 1;
    };
  }, []);

  // A different repository is a different run: forget the previous one and orphan its loop.
  useEffect(() => {
    token.current += 1;
    busy.current = false;
    setState({ phase: "idle", flowIds: [] });
  }, [owner, repo]);

  const start = useCallback(
    async (flowIds?: string[]) => {
      if (busy.current) return;
      busy.current = true;
      const current = token.current + 1;
      token.current = current;
      const isCurrent = () => token.current === current;
      const covered = flowIds ?? [];
      setState({ phase: "starting", flowIds: covered });
      try {
        const { runId } = await startOnDemandRun(owner, repo, flowIds);
        if (!isCurrent()) return;
        setState({ phase: "running", flowIds: covered });
        // Poll until the run leaves "running". A failed poll is retried a few times; an auth failure or
        // repeated failures end the follow-up with a visible message so the controls come back.
        let failures = 0;
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
          if (!isCurrent()) return;
          let detail: Awaited<ReturnType<typeof getFlowcheckRun>> | undefined;
          try {
            detail = await getFlowcheckRun(runId);
            failures = 0;
          } catch (reason) {
            failures += 1;
            if (isAuthFailure(reason) || failures >= MAX_POLL_FAILURES) {
              if (isCurrent()) setState({ phase: "idle", flowIds: covered, error: LOST_CONTACT });
              return;
            }
            continue;
          }
          if (detail.run.status === "running") continue;
          if (!isCurrent()) return;
          setState({ phase: "finished", flowIds: covered, run: detail.run });
          finished.current?.(detail.run);
          return;
        }
      } catch (reason) {
        if (isCurrent()) setState({ phase: "idle", flowIds: covered, error: errorMessage(reason) });
      } finally {
        if (isCurrent()) busy.current = false;
      }
    },
    [owner, repo],
  );

  const dismiss = useCallback(() => setState({ phase: "idle", flowIds: [] }), []);

  return { state, start, dismiss };
}
