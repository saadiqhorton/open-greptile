import type { Finding } from "../api";
import type { DiffRow } from "../diff";
import { severityLabel } from "../format";
import { DiffLine } from "./DiffLine";

/**
 * One finding, rendered the same way in the findings list and inside its file's diff (P1-03). In the list it
 * carries its own mini diff (`snippet`); anchored under a line of the full diff it does not repeat the code.
 * The actions are optional so an anchored card can offer only what makes sense there. Severity is text, coloured
 * by the `data-severity` attribute; the card is focusable so the F, ⇧C and ⇧S shortcuts can act on it.
 */
export function FindingCard({ finding, outside, id, targeted, snippet, language = "text", onAsk, onCopy, onViewInDiff, onActive }: {
  finding: Finding;
  /** The finding cites a line the persisted diff does not contain. */
  outside?: boolean;
  id?: string;
  /** This is the finding a deep link or a reference asked for. */
  targeted?: boolean;
  /** The changed lines around the cited line, shown at the top of the card. */
  snippet?: DiffRow[];
  language?: string;
  onAsk?: () => void;
  onCopy?: () => void;
  onViewInDiff?: () => void;
  /** Called with true when focus enters the card and false when it leaves, for the keyboard shortcuts. */
  onActive?: (active: boolean) => void;
}) {
  const sev = severityLabel(finding.severity);
  return (
    <li
      className="finding-card"
      data-severity={sev.code || finding.severity}
      id={id}
      data-target={targeted ? "finding" : undefined}
      tabIndex={onActive ? 0 : undefined}
      aria-label={onActive ? finding.title : undefined}
      onFocus={onActive ? () => onActive(true) : undefined}
      onBlur={onActive ? (event) => { if (!event.currentTarget.contains(event.relatedTarget)) onActive(false); } : undefined}
    >
      <div className="finding-head">
        <span className="sev" data-severity={sev.code}>{sev.code ? `${sev.code} ${sev.word}` : sev.word}</span>
        {outside && <span className="finding-outside">Outside diff</span>}
        <code className="finding-location">{finding.path}:{finding.line}</code>
      </div>
      {snippet && snippet.length > 0 && (
        <div className="finding-snippet" role="group" aria-label={`Changed lines around ${finding.path}:${finding.line}`}>
          <ol className="diff-lines">{snippet.map((row, index) => <DiffLine key={index} row={row} language={language} target={false} />)}</ol>
        </div>
      )}
      <div className="finding-body">
        <h4 className="finding-title">{finding.title}</h4>
        <p>{finding.detail}</p>
        {finding.suggestion && <pre className="finding-fix"><b>fix</b><span>{finding.suggestion}</span></pre>}
        <div className="finding-actions">
          {onViewInDiff && <button className="button" type="button" onClick={onViewInDiff}>View in diff</button>}
          {onAsk && <button className="button" type="button" onClick={onAsk}>Ask in chat <kbd aria-hidden="true">⇧C</kbd></button>}
          {onCopy && <button className="button" type="button" onClick={onCopy}>Copy fix prompt <kbd aria-hidden="true">F</kbd></button>}
        </div>
      </div>
    </li>
  );
}
