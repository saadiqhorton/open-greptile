import type { Finding } from "../api";

/** P0/P1 are errors; P2 is attention. Reviews stored before P1-05 still carry the old labels. */
function severityTone(severity: string) {
  return severity === "P0" || severity === "P1" || severity === "critical" || severity === "high" ? "error" : "attention";
}

/**
 * One finding, rendered the same way in the findings list and inside its file's
 * diff (P1-03). The actions are optional so an anchored card can offer only what
 * makes sense there.
 */
export function FindingCard({ finding, outside, id, targeted, onAsk, onCopy, onViewInDiff }: {
  finding: Finding;
  /** The finding cites a line the persisted diff does not contain. */
  outside?: boolean;
  id?: string;
  /** This is the finding a deep link or a reference asked for. */
  targeted?: boolean;
  onAsk?: () => void;
  onCopy?: () => void;
  onViewInDiff?: () => void;
}) {
  return (
    <li className="finding-card" data-severity={finding.severity} id={id} data-target={targeted ? "finding" : undefined}>
      <div className="finding-title">
        <span className="badge" data-tone={severityTone(finding.severity)}>{finding.severity}</span>
        {outside && <span className="badge">Outside diff</span>}
        <strong>{finding.title}</strong>
      </div>
      <code className="finding-location">{finding.path}:{finding.line}</code>
      <p>{finding.detail}</p>
      {finding.suggestion && <pre>{finding.suggestion}</pre>}
      <div className="finding-actions">
        {onViewInDiff && <button className="button secondary finding-ask" type="button" onClick={onViewInDiff}>View in diff</button>}
        {onAsk && <button className="button secondary finding-ask" type="button" onClick={onAsk}>Ask in PR chat</button>}
        {onCopy && <button className="text-action" type="button" onClick={onCopy}>Copy fix prompt</button>}
      </div>
    </li>
  );
}
