import { useMemo } from "react";
import { highlight, renderMarkdown, sanitizeHtml } from "../markdown";

/** Renders untrusted Markdown (tour, chat answers, summaries) as sanitized HTML. */
export function Markdown({ source, className }: { source: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(source), [source]);
  return <div className={className ? `markdown ${className}` : "markdown"} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function HighlightedCode({ source, language }: { source: string; language?: string }) {
  const result = useMemo(() => highlight(source, language), [source, language]);
  const html = useMemo(() => sanitizeHtml(result.html), [result]);
  return (
    <pre className="code-block" data-language={result.language}>
      <code className={`hljs${result.language ? ` language-${result.language}` : ""}`} dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}
