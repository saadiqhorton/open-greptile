import { useEffect, useMemo, useRef, useState } from "react";
import { highlight, markdownIsOversized, markdownPreviewLimit, renderGithubMarkdown, renderMarkdown, safeGithubImageUrl, sanitizeHtml } from "../markdown";
import { ScreenshotViewer, type ScreenshotImage } from "./ScreenshotViewer";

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
  const container = useRef<HTMLDivElement>(null);
  const [viewing, setViewing] = useState<{ image: ScreenshotImage; trigger: HTMLImageElement }>();

  useEffect(() => {
    if (!github || oversized || !container.current) return;
    const root = container.current;
    const cleanups: Array<() => void> = [];
    for (const image of root.querySelectorAll<HTMLImageElement>("img")) {
      const src = safeGithubImageUrl(image.getAttribute("src") ?? "");
      if (!src) continue;
      image.tabIndex = 0;
      image.setAttribute("aria-haspopup", "dialog");
      image.setAttribute("data-screenshot-trigger", "");
      if (!image.alt) image.setAttribute("aria-label", "View screenshot");
      const activate = (event: Event) => {
        if (event instanceof KeyboardEvent) {
          if (event.key !== "Enter" && event.key !== " ") return;
        } else if (event instanceof MouseEvent && event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        image.focus({ preventScroll: true });
        setViewing({ image: { src, alt: image.alt || "Screenshot" }, trigger: image });
      };
      image.addEventListener("click", activate);
      image.addEventListener("keydown", activate);
      cleanups.push(() => {
        image.removeEventListener("click", activate);
        image.removeEventListener("keydown", activate);
      });
    }
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [github, oversized, html]);

  // The native dialog already returns focus to the trigger on close. A deferred focus call here could
  // land after the reader has moved on (for example to the next screenshot) and steal their keypress.
  function closeViewer() {
    setViewing(undefined);
  }

  if (!oversized) return (
    <>
      <div ref={container} className={classes} dangerouslySetInnerHTML={{ __html: html }} />
      {github && <ScreenshotViewer image={viewing?.image} onClose={closeViewer} />}
    </>
  );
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
