import { useMemo } from "react";
import { highlight } from "../markdown";
import type { DiffRow } from "../diff";

function highlightRow(row: DiffRow, language: string) {
  // `text` is not a registered grammar, so highlight() escapes the line and leaves it plain.
  return highlight(row.text, language).html;
}

export function DiffLine({ row, language, target }: { row: DiffRow; language: string; target: boolean }) {
  const html = useMemo(() => highlightRow(row, language), [row, language]);
  if (row.kind === "hunk") {
    return <li className="diff-row" data-kind="hunk"><code className="diff-code">{row.text}</code></li>;
  }
  if (row.kind === "note") {
    return <li className="diff-row" data-kind="note"><code className="diff-code">{row.text}</code></li>;
  }
  const sign = row.kind === "add" ? "+" : row.kind === "delete" ? "−" : " ";
  return (
    <li className="diff-row" data-kind={row.kind} data-target={target ? "line" : undefined} data-line={row.newLine ?? row.oldLine}>
      <span className="diff-gutter" aria-hidden="true">{row.oldLine ?? ""}</span>
      <span className="diff-gutter" aria-hidden="true">{row.newLine ?? ""}</span>
      <code className="diff-sign" aria-hidden="true">{sign}</code>
      <code className="diff-code" dangerouslySetInnerHTML={{ __html: html }} />
    </li>
  );
}
