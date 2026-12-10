import { useState } from "react";
import { errorMessage, update } from "../api";
import type { Job } from "../api";
import { Markdown } from "./Markdown";

export function CodeTour({ job, onAsk, hidden, id, labelledBy }: { job: Job; onAsk: (question: string) => void; hidden: boolean; id: string; labelledBy: string }) {
  const [tour, setTour] = useState("");
  const [demo, setDemo] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function generate() {
    setLoading(true);
    setError("");
    try {
      const result = await update<{ tour: string; demo?: boolean }>(`/api/reviews/${encodeURIComponent(job.id)}/tour`, {});
      setTour(result.tour);
      setDemo(result.demo === true);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="tour-view" id={id} role="tabpanel" aria-labelledby={labelledBy} tabIndex={0} hidden={hidden}>
      <div className="feature-view-heading"><div><span className="eyebrow">GUIDED WALKTHROUGH</span><h3>Code tour</h3><p>Follow how this pull request changes the code and where the review found risk.</p></div><button className="button primary" type="button" onClick={() => void generate()} disabled={loading}>{loading ? "Building tour…" : tour ? "Regenerate tour" : "Generate code tour"}</button></div>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {tour ? <>{demo && <span className="badge tour-demo-badge">Demo fixture</span>}<Markdown className="tour-content" source={tour} /></> : <div className="feature-empty"><strong>Tour the change with repository context</strong><p>The worker builds a file-by-file walkthrough from the PR diff, findings, and surrounding source using your configured review provider. Code stays out of Convex.</p><button className="button secondary" type="button" onClick={() => onAsk("Walk me through this pull request file by file.")}>Ask in PR chat instead</button></div>}
    </section>
  );
}
