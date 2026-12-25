import { useEffect, useState } from "react";
import { buildSandboxImage, getSandboxStatus } from "../flowcheck-api";
import type { SandboxStatus } from "../flowcheck-api";

const BUILD_POLL_MS = 5000;

function imageText(status: SandboxStatus): string {
  if (!status.docker.available) return "Needs Docker";
  switch (status.image.state) {
    case "ready": return "Ready";
    case "building": return "Building…";
    case "failed": return "Build failed";
    case "missing": return "Not built yet";
  }
}

function hint(status: SandboxStatus): string {
  if (!status.docker.available) return "Docker is not reachable from this worker, so Flowcheck cannot start its sandbox. Install Docker on the worker's machine, or give the worker access to it.";
  switch (status.image.state) {
    case "ready": return "Flowcheck runs each pull request's flows in this image.";
    case "building": return "The first build downloads the browser image and takes a few minutes.";
    case "failed": return status.image.error ? `Docker said: ${status.image.error}` : "Docker could not build the image.";
    case "missing": return "The worker builds it the first time flows run. Build it now to skip that wait.";
  }
}

/** Docker and sandbox image status for Flowcheck, with a button to build the image. */
export function FlowcheckSandbox() {
  const [status, setStatus] = useState<SandboxStatus>();
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [poll, setPoll] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    getSandboxStatus(controller.signal)
      .then((value) => { if (!controller.signal.aborted) { setStatus(value); setError(""); } })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Something went wrong."); });
    return () => controller.abort();
  }, [poll]);

  const building = status?.image.state === "building";
  useEffect(() => {
    if (!building) return;
    const timer = setTimeout(() => setPoll((value) => value + 1), BUILD_POLL_MS);
    return () => clearTimeout(timer);
  }, [building, poll]);

  async function build() {
    setStarting(true);
    setError("");
    try {
      await buildSandboxImage();
      setPoll((value) => value + 1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Something went wrong.");
    } finally {
      setStarting(false);
    }
  }

  const canBuild = status?.docker.available === true && (status.image.state === "missing" || status.image.state === "failed");

  return (
    <section className="card settings-section flowcheck-sandbox" aria-labelledby="flowcheck-sandbox-title">
      <header className="worker-overview-header">
        <h2 id="flowcheck-sandbox-title">Flowcheck sandbox</h2>
        {canBuild && <button className="button secondary" type="button" disabled={starting} onClick={() => void build()}>{starting ? "Starting…" : status.image.state === "failed" ? "Try the build again" : "Build image now"}</button>}
      </header>
      {!status && !error && <p className="subtle" role="status">Checking Docker…</p>}
      {status && (
        <>
          <dl className="settings-pairs worker-overview-values flowcheck-sandbox-values">
            <div><dt>Docker</dt><dd>{status.docker.available ? `Available${status.docker.version ? ` · ${status.docker.version}` : ""}` : "Not available"}</dd></div>
            <div><dt>Sandbox image</dt><dd data-state={status.docker.available ? status.image.state : "missing"}>{imageText(status)}</dd></div>
          </dl>
          <p className="subtle flowcheck-sandbox-hint" role="status">{hint(status)}</p>
        </>
      )}
      {error && <p className="message error-message" role="alert">{error}</p>}
    </section>
  );
}
