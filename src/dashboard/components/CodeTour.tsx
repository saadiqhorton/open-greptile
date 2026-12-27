import { useMemo, useRef, useState } from "react";
import { errorMessage, update } from "../api";
import type { Finding, Job, ReviewDiffFile } from "../api";
import { parsePatch, splitTourSections } from "../diff";
import { useHotkeys } from "../hotkeys";
import { Markdown } from "./Markdown";

/** Lines of changed code shown beside one step; a longer file says how much was left out. */
const MAX_STEP_CODE_ROWS = 400;

const MARKERS: Record<string, string> = { add: "+", delete: "−", context: " ", note: "", hunk: "" };

/**
 * The code tour. Its steps are the tour's sections in order: a file heading that names a changed file becomes a
 * step with the changed code of that file beside it and an anchor into the full diff (P1-04). Left and Right move
 * between steps while the tour is shown. A tour whose headings do not match the diff renders as one step per
 * section, each without code, exactly as before.
 */
export function CodeTour({ job, findings, diffFiles, onAsk, onOpen, hidden, id, labelledBy }: {
  job: Job;
  findings: Finding[];
  diffFiles: ReviewDiffFile[];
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
  const [step, setStep] = useState(0);
  const files = useMemo(() => diffFiles.map((file) => file.path), [diffFiles]);
  const sections = useMemo(() => (tour ? splitTourSections(tour, files) : []), [tour, files]);
  const filesByPath = useMemo(() => new Map(diffFiles.map((file) => [file.path, file])), [diffFiles]);
  const current = Math.min(step, Math.max(0, sections.length - 1));
  const view = useRef<HTMLElement>(null);

  function goTo(next: number) {
    const target = Math.max(0, Math.min(sections.length - 1, next));
    setStep(target);
    window.requestAnimationFrame(() => view.current?.querySelector(`[data-step="${target}"]`)?.scrollIntoView({ block: "nearest" }));
  }

  useHotkeys((key) => {
    if (key !== "ArrowLeft" && key !== "ArrowRight") return;
    goTo(current + (key === "ArrowRight" ? 1 : -1));
    return true;
  }, !hidden && sections.length > 1);

  function stepCode(path: string) {
    const file = filesByPath.get(path);
    if (!file) return null;
    const rows = parsePatch(file.patch);
    if (rows.length === 0) return null;
    return (
      <div className="tour-step-code" role="region" aria-label={`Changed code in ${path}`}>
        {rows.slice(0, MAX_STEP_CODE_ROWS).map((row, index) => (
          <div className="tour-code-row" data-kind={row.kind} key={index}>
            <span className="tour-code-number">{row.newLine ?? row.oldLine ?? ""}</span>
            <span className="tour-code-text">{MARKERS[row.kind]}{row.text}</span>
          </div>
        ))}
        {rows.length > MAX_STEP_CODE_ROWS && <p className="subtle">Showing the first {MAX_STEP_CODE_ROWS} of {rows.length} lines of this file. The full diff has the rest.</p>}
      </div>
    );
  }

  async function generate() {
    setLoading(true);
    setError("");
    try {
      const result = await update<{ tour: string; demo?: boolean }>(`/api/reviews/${encodeURIComponent(job.id)}/tour`, {});
      setTour(result.tour);
      setDemo(result.demo === true);
      setStep(0);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }

  return (
    <section ref={view} className="tour-view" id={id} role="tabpanel" aria-labelledby={labelledBy} tabIndex={0} hidden={hidden}>
      <div className="feature-view-heading"><div><span className="eyebrow">GUIDED WALKTHROUGH</span><h3>Code tour</h3><p>Follow how this pull request changes the code and where the review found risk.</p></div><button className="button primary" type="button" onClick={() => void generate()} disabled={loading}>{loading ? "Building tour…" : tour ? "Regenerate tour" : "Generate code tour"}</button></div>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {tour ? <>{demo && <span className="badge tour-demo-badge">Demo fixture</span>}
        {sections.length > 0 && <div className="tour-steps" role="group" aria-label="Tour steps">
          <button className="button secondary" type="button" onClick={() => goTo(current - 1)} disabled={current === 0}>Previous step</button>
          <span role="status">Step {current + 1} of {sections.length}</span>
          <button className="button secondary" type="button" onClick={() => goTo(current + 1)} disabled={current >= sections.length - 1}>Next step</button>
        </div>}
        <div className="tour-content">
          {sections.map((section, index) => section.path ? (
            <article className="tour-section" key={`${section.path}-${index}`} data-path={section.path} data-step={index} aria-current={index === current ? "step" : undefined}>
              <div className="tour-section-head">
                <code>{section.path}</code>
                <button className="text-action" type="button" onClick={() => onOpen(section.path!, findings.find((finding) => finding.path === section.path)?.line)}>View in diff <span aria-hidden="true">→</span></button>
              </div>
              <Markdown className="tour-section-body" source={section.body} />
              {stepCode(section.path)}
            </article>
          ) : <div key={index} data-step={index} aria-current={index === current ? "step" : undefined}><Markdown className="tour-content-intro" source={section.body} /></div>)}
        </div>
      </> : <div className="feature-empty"><strong>Tour the change with repository context</strong><p>The worker builds a file-by-file walkthrough from the PR diff, findings, and surrounding source using your configured review provider. Code stays out of Convex.</p><button className="button secondary" type="button" onClick={() => onAsk("Walk me through this pull request file by file.")}>Ask in PR chat instead</button></div>}
    </section>
  );
}
