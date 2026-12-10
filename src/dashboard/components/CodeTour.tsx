import { useMemo, useState } from "react";
import { errorMessage, update } from "../api";
import type { Finding, Job } from "../api";
import { splitTourSections } from "../diff";
import { Markdown } from "./Markdown";

/**
 * The code tour. Its file headings that name a changed file become anchors into
 * the full diff (P1-04); a tour whose headings do not match the diff renders as
 * one block, exactly as before.
 */
export function CodeTour({ job, findings, files, onAsk, onOpen, hidden, id, labelledBy }: {
  job: Job;
  findings: Finding[];
  files: string[];
  onAsk: (question: string) => void;
  onOpen: (file: string, line?: number) => void;
  hidden: boolean;
  id: string;
  labelledBy: string;
}) {
  const [tour, setTour] = useState("");
  const [demo, setDemo] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const sections = useMemo(() => (tour ? splitTourSections(tour, files) : []), [tour, files]);

  function lineFor(path: string) {
    return findings.find((finding) => finding.path === path)?.line;
  }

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
      {tour ? <>{demo && <span className="badge tour-demo-badge">Demo fixture</span>}
        <div className="tour-content">
          {sections.map((section, index) => section.path ? (
            <article className="tour-section" key={`${section.path}-${index}`} data-path={section.path}>
              <div className="tour-section-head">
                <code>{section.path}</code>
                <button className="text-action" type="button" onClick={() => onOpen(section.path!, lineFor(section.path!))}>View in diff <span aria-hidden="true">→</span></button>
              </div>
              <Markdown className="tour-section-body" source={section.body} />
            </article>
          ) : <Markdown key={index} className="tour-content-intro" source={section.body} />)}
        </div>
      </> : <div className="feature-empty"><strong>Tour the change with repository context</strong><p>The worker builds a file-by-file walkthrough from the PR diff, findings, and surrounding source using your configured review provider. Code stays out of Convex.</p><button className="button secondary" type="button" onClick={() => onAsk("Walk me through this pull request file by file.")}>Ask in PR chat instead</button></div>}
    </section>
  );
}
