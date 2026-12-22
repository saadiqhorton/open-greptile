import type { Worker } from "../api";

export function WorkerStatus({ worker, connectionProblem }: { worker?: Worker; connectionProblem: boolean }) {
  const status = connectionProblem ? "Connection issue" : !worker ? "Connecting" : worker.demo ? "Demo mode" : !worker.configured ? "Setup needed" : worker.coordinatorUnavailable ? "Convex unavailable" : worker.active ? "Connected" : "Offline";
  return (
    <div className="worker-card">
      <span className="worker-indicator" data-online={!connectionProblem && worker?.active === true} />
      <div>
        <strong>Review worker</strong>
          <span>{status}{worker?.configured && worker.mode ? ` · ${worker.mode} mode` : ""}</span>
      </div>
    </div>
  );
}
