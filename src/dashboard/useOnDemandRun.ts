import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "./api";
import { getFlowcheckRun, startOnDemandRun } from "./flowcheck-api";
import type { FlowcheckRun } from "../flowcheck/types";

const POLL_MS = 1000;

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
  const alive = useRef(true);
  const finished = useRef(onFinished);
  finished.current = onFinished;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // A different repository is a different run: forget the previous one.
  useEffect(() => {
    busy.current = false;
    setState({ phase: "idle", flowIds: [] });
  }, [owner, repo]);

  const start = useCallback(
    async (flowIds?: string[]) => {
      if (busy.current) return;
      busy.current = true;
      const covered = flowIds ?? [];
      setState({ phase: "starting", flowIds: covered });
      try {
        const { runId } = await startOnDemandRun(owner, repo, flowIds);
        if (!alive.current) return;
        setState({ phase: "running", flowIds: covered });
        // Poll until the run leaves "running". A failed poll is retried; only a failed start is shown.
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
          if (!alive.current) return;
          let detail: Awaited<ReturnType<typeof getFlowcheckRun>> | undefined;
          try {
            detail = await getFlowcheckRun(runId);
          } catch {
            continue;
          }
          if (detail.run.status === "running") continue;
          setState({ phase: "finished", flowIds: covered, run: detail.run });
          finished.current?.(detail.run);
          return;
        }
      } catch (reason) {
        if (alive.current) setState({ phase: "idle", flowIds: covered, error: errorMessage(reason) });
      } finally {
        busy.current = false;
      }
    },
    [owner, repo],
  );

  const dismiss = useCallback(() => setState({ phase: "idle", flowIds: [] }), []);

  return { state, start, dismiss };
}
