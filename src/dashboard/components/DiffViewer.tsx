import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import type { Finding, ReviewDiff, ReviewDiffFile } from "../api";
import { anchorFindings, fileAnchor, languageForPath } from "../diff";
import { DiffLine } from "./DiffLine";
import { FindingCard } from "./FindingCard";
import { PanelResize, usePanelWidth } from "./PanelResize";
import { useHotkeys } from "../hotkeys";

const STATUS_LABEL: Record<string, string> = { A: "Added", M: "Modified", D: "Deleted", R: "Renamed", C: "Copied" };
const MAX_HIGHLIGHT_CHARS = 120_000;

/** One arrow press moves the diff this far, about one text line. */
const DIFF_SCROLL_STEP = 48;

function statusLabel(status: string) {
  return STATUS_LABEL[status] ?? "Changed";
}

/** The nearest ancestor that actually scrolls vertically: the review pane on the desktop layout, the page when stacked. */
function verticalScroller(node: HTMLElement): HTMLElement | undefined {
  for (let current: HTMLElement | null = node; current; current = current.parentElement) {
    if (current.scrollHeight > current.clientHeight && /auto|scroll/.test(getComputedStyle(current).overflowY)) return current;
  }
  return undefined;
}

function FileSection({ file, findings, language, target, selected, reviewed, collapsed, onToggle, onAsk, onCopy, onActiveFinding, onOpenFile, onHover }: {
  file: ReviewDiffFile;
  findings: Finding[];
  language: string;
  target?: { line?: number; findingIndex?: number };
  selected: boolean;
  reviewed: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onAsk: (index: number) => void;
  onCopy: (finding: Finding) => void;
  /** Focus entering or leaving an anchored finding card, so the F shortcut can act on it. */
  onActiveFinding?: (index: number, active: boolean) => void;
  onOpenFile: (file: string, line?: number) => void;
  onHover: (path: string | undefined) => void;
}) {
  const { rows, anchored } = useMemo(() => anchorFindings(file, findings), [file, findings]);
  const byRow = useMemo(() => {
    const map = new Map<number, typeof anchored>();
    for (const entry of anchored) map.set(entry.row, [...(map.get(entry.row) ?? []), entry]);
    return map;
  }, [anchored]);
  const targetRow = target?.findingIndex === undefined ? target?.line : undefined;
  return (
    <article className="diff-file" id={fileAnchor(file.path)} data-path={file.path} data-selected={selected} data-reviewed={reviewed} onMouseEnter={() => onHover(file.path)} onMouseLeave={() => onHover(undefined)}>
      <h3 className="diff-file-head">
        <button className="diff-file-toggle" type="button" aria-expanded={!collapsed} onClick={onToggle}>
          <span className="diff-file-chevron" aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
          <span className="diff-file-status" data-status={file.status}>{file.status}</span>
          <code className="diff-file-path">{file.path}</code>
          <span className="diff-file-stats"><span className="diff-additions">+{file.additions}</span> <span className="diff-deletions">−{file.deletions}</span></span>
          <span className="sr-only"> {statusLabel(file.status)} file, {collapsed ? "collapsed" : "expanded"}</span>
        </button>
      </h3>
      {reviewed && <span className="diff-file-reviewed">Reviewed</span>}
      {!collapsed && (
        <div className="diff-body">
          {rows.length === 0 ? <p className="subtle diff-empty-file">No textual changes to show for this file.</p> : (
            <ol className="diff-lines">
              {rows.map((row, index) => (
                <Fragment key={index}>
                  <DiffLine row={row} language={language} target={targetRow !== undefined && (row.newLine ?? row.oldLine) === targetRow} />
                  {(byRow.get(index) ?? []).map(({ finding, index: findingIndex }) => (
                    <FindingCard
                      key={findingIndex}
                      finding={finding}
                      id={`finding-${findingIndex}`}
                      targeted={target?.findingIndex === findingIndex}
                      onAsk={() => onAsk(findingIndex)}
                      onCopy={() => onCopy(finding)}
                      onActive={onActiveFinding ? (active) => onActiveFinding(findingIndex, active) : undefined}
                      onViewInDiff={() => onOpenFile(finding.path, finding.line)}
                    />
                  ))}
                </Fragment>
              ))}
            </ol>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * The full diff of the reviewed revision: a file tree, a highlighted unified
 * diff per file with a collapse control, and each finding inside its file's diff
 * at the line it cites (P1-02, P1-03). Findings that cite a line outside the
 * persisted hunks are grouped below the tree. `target` is what a deep link, a
 * tour heading or a chat reference asks for; the viewer expands that file and
 * scrolls to the line or the finding on it (P1-04).
 */
export function DiffViewer({ diff, findings, inlineCount, visible, target, onOpenFile, onAsk, onCopy, onActiveFinding }: {
  diff: ReviewDiff;
  findings: Finding[];
  inlineCount: number;
  visible: boolean;
  target?: { file?: string; line?: number };
  onOpenFile: (file: string, line?: number) => void;
  onAsk: (index: number) => void;
  onCopy: (finding: Finding) => void;
  onActiveFinding?: (index: number, active: boolean) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const filePanel = usePanelWidth("changed-files");
  const items = useRef(new Map<string, HTMLButtonElement>());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selected, setSelected] = useState<string | undefined>(() => target?.file ?? diff.files[0]?.path);
  const [reviewed, setReviewed] = useState<ReadonlySet<string>>(() => new Set());
  const hovered = useRef<string | undefined>(undefined);
  // R toggles the reviewed state of the file under the pointer. Local to this view; nothing is stored.
  useHotkeys((key) => {
    const path = hovered.current;
    if (key !== "r" || path === undefined) return false;
    setReviewed((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    return true;
  }, visible);
  const findingTarget = useMemo(
    () => (target?.file === undefined ? -1 : findings.findIndex((finding) => finding.path === target.file && finding.line === target.line)),
    [findings, target?.file, target?.line],
  );
  const anchoredIndexes = useMemo(() => {
    const placed = new Set<number>();
    for (const file of diff.files) for (const entry of anchorFindings(file, findings).anchored) placed.add(entry.index);
    return placed;
  }, [diff.files, findings]);
  const outside = findings.map((finding, index) => ({ finding, index })).filter(({ index }) => !anchoredIndexes.has(index));

  // A deep link, a tour heading or a chat reference selects and expands its file.
  useEffect(() => {
    if (!target?.file) return;
    setSelected(target.file);
    setCollapsed((current) => {
      if (!current.has(target.file!)) return current;
      const next = new Set(current);
      next.delete(target.file!);
      return next;
    });
  }, [target?.file, target?.line]);

  // Scroll once the panel is on screen, after the target file has been expanded. A deep link to a
  // file without a line (the file tree writes those) still has to end up at that file.
  useEffect(() => {
    if (!visible || !target?.file) return;
    const node = container.current?.querySelector<HTMLElement>("[data-target]")
      ?? document.getElementById(fileAnchor(target.file));
    node?.scrollIntoView({ block: node?.dataset.target ? "center" : "start" });
  }, [visible, target?.file, target?.line, collapsed, diff]);

  function select(file: ReviewDiffFile, scroll: boolean) {
    setSelected(file.path);
    setCollapsed((current) => {
      if (!current.has(file.path)) return current;
      const next = new Set(current);
      next.delete(file.path);
      return next;
    });
    if (scroll) document.getElementById(fileAnchor(file.path))?.scrollIntoView({ block: "start" });
    onOpenFile(file.path, undefined);
  }

  function toggle(file: ReviewDiffFile) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(file.path)) next.delete(file.path);
      else next.add(file.path);
      return next;
    });
  }

  function navigate(event: KeyboardEvent<HTMLUListElement>) {
    const index = diff.files.findIndex((file) => file.path === selected);
    const move = (next: number) => {
      const file = diff.files[Math.max(0, Math.min(diff.files.length - 1, next))];
      setSelected(file.path);
      items.current.get(file.path)?.focus();
    };
    if (event.key === "ArrowDown") move(index + 1);
    else if (event.key === "ArrowUp") move(index <= 0 ? 0 : index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(diff.files.length - 1);
    else if (event.key === "ArrowLeft" && index >= 0) {
      const file = diff.files[index];
      if (!collapsed.has(file.path)) setCollapsed((current) => new Set(current).add(file.path));
    } else if (event.key === "ArrowRight" && index >= 0) {
      const file = diff.files[index];
      setCollapsed((current) => {
        if (!current.has(file.path)) return current;
        const next = new Set(current);
        next.delete(file.path);
        return next;
      });
    } else if (event.key === "Enter" && index >= 0) {
      select(diff.files[index], true);
    } else return;
    event.preventDefault();
  }

  // Up and Down scroll the diff while focus is in its content; the changed-files tree keeps its own arrow keys.
  function scrollDiff(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.target instanceof Element && event.target.closest("#diff-file-tree")) return;
    const scroller = verticalScroller(event.currentTarget);
    if (!scroller) return;
    event.preventDefault();
    scroller.scrollBy({ top: event.key === "ArrowDown" ? DIFF_SCROLL_STEP : -DIFF_SCROLL_STEP });
  }

  return (
    <div className="diff-viewer" ref={container} onKeyDown={scrollDiff}>
      <p className="diff-note">
        {diff.files.length} {diff.files.length === 1 ? "file" : "files"} in this diff
        {diff.skipped > 0 ? `, ${diff.skipped} changed ${diff.skipped === 1 ? "file" : "files"} outside the review limits of this diff view (reviewed; not shown here)` : ""}.
        {" "}Use the arrow keys to move between files, Enter to jump, and the file header to collapse it.
      </p>
      <div className="diff-layout" style={filePanel.width ? { "--files-width": `${filePanel.width}px` } as CSSProperties : undefined}>
        <nav className="diff-tree" id="diff-file-tree" aria-label="Changed files">
          <span className="diff-tree-label">Changed files</span>
          <ul role="tree" aria-label="Changed files" onKeyDown={navigate}>
            {diff.files.map((file) => (
              <li role="none" key={file.path}>
                <button
                  ref={(node) => { if (node) items.current.set(file.path, node); else items.current.delete(file.path); }}
                  className="diff-tree-item"
                  type="button"
                  role="treeitem"
                  aria-selected={file.path === selected}
                  aria-expanded={!collapsed.has(file.path)}
                  tabIndex={file.path === selected ? 0 : -1}
                  data-reviewed={reviewed.has(file.path)}
                  onClick={() => select(file, true)}
                >
                  <span className="diff-file-status" data-status={file.status}>{file.status}</span>
                  <span className="diff-tree-path">{file.path}</span>
                  <span className="diff-tree-stats"><span className="diff-additions">+{file.additions}</span> <span className="diff-deletions">−{file.deletions}</span></span>
                </button>
              </li>
            ))}
          </ul>
          {outside.length > 0 && (
            <a className="diff-tree-outside" href="#diff-outside" onClick={(event) => { event.preventDefault(); document.getElementById("diff-outside")?.scrollIntoView({ block: "start" }); }}>
              {outside.length} finding{outside.length === 1 ? "" : "s"} outside the diff
            </a>
          )}
        </nav>
        <PanelResize panelId="diff-file-tree" label="Resize changed files" min={128} max={420} fraction={0.42} onResize={filePanel.resize} />
        <div className="diff-files">
          {diff.files.map((file) => (
            <FileSection
              key={file.path}
              file={file}
              findings={findings}
              language={file.patch.length > MAX_HIGHLIGHT_CHARS ? "text" : languageForPath(file.path)}
              target={file.path === target?.file ? { line: target.line, findingIndex: findingTarget >= 0 ? findingTarget : undefined } : undefined}
              selected={file.path === selected}
              reviewed={reviewed.has(file.path)}
              onHover={(path) => { hovered.current = path; }}
              collapsed={collapsed.has(file.path)}
              onToggle={() => toggle(file)}
              onAsk={onAsk}
              onCopy={onCopy}
              onActiveFinding={onActiveFinding}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      </div>
      {outside.length > 0 && (
        <section className="diff-outside" id="diff-outside" aria-labelledby="diff-outside-title">
          <div className="findings-heading">
            <div><h3 id="diff-outside-title">Findings outside the diff</h3><p>Cited in files or lines this diff does not show, so there is no hunk to place them in.</p></div>
          </div>
          <ul className="findings">
            {outside.map(({ finding, index }) => (
              <FindingCard
                key={index}
                finding={finding}
                outside={index >= inlineCount}
                onAsk={() => onAsk(index)}
                onCopy={() => onCopy(finding)}
                onActive={onActiveFinding ? (active) => onActiveFinding(index, active) : undefined}
                onViewInDiff={() => onOpenFile(finding.path, finding.line)}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
