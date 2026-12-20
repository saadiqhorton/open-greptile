import { useMemo, useState } from "react";
import { highlight, markdownIsOversized, markdownPreviewLimit, renderGithubMarkdown, renderMarkdown, sanitizeHtml } from "../markdown";

/**
 * Renders untrusted Markdown (tour, chat answers, summaries) as sanitized HTML.
 * Output past the size cap is shown as source, so a wall of model markup cannot
 * block the main thread; "Show all" reveals the rest of the raw text.
 */
export function Markdown({ source, className, github = false }: { source: string; className?: string; /** Allow GitHub-hosted screenshots, for PR descriptions and comments. */ github?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const oversized = markdownIsOversized(source);
  const html = useMemo(() => (oversized ? "" : github ? renderGithubMarkdown(source) : renderMarkdown(source)), [source, oversized, github]);
  const classes = className ? `markdown ${className}` : "markdown";
  if (!oversized) return <div className={classes} dangerouslySetInnerHTML={{ __html: html }} />;
  const shown = expanded ? source : source.slice(0, markdownPreviewLimit);
  return (
    <div className={`${classes} markdown-capped`} data-expanded={expanded}>
      <p className="markdown-capped-note">This output is too large to format here ({source.length} characters). Showing it as source text instead.</p>
      <pre className="code-block markdown-capped-source">{expanded ? shown : `${shown}\n…`}</pre>
      <button className="button secondary markdown-capped-toggle" type="button" onClick={() => setExpanded((current) => !current)}>
        {expanded ? "Show less" : `Show all ${source.length} characters`}
      </button>
    </div>
  );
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
