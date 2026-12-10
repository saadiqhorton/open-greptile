import { useEffect, useState } from "react";

type Mermaid = (typeof import("mermaid"))["default"];

/**
 * Diagram sources past this size are shown as source instead of being laid out. Mermaid's layout
 * grows quickly with node and edge count, and the SVG is thrown away anyway when it fails.
 */
const diagramSizeLimit = 4_000;

let loader: Promise<Mermaid> | undefined;
let renderCount = 0;

function token(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// Mermaid is large, so it loads on demand in its own chunk, themed from the CSS tokens.
function loadMermaid() {
  loader ??= import("mermaid").then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      suppressErrorRendering: true,
      theme: "base",
      fontFamily: getComputedStyle(document.body).fontFamily,
      themeVariables: {
        fontSize: "12px",
        background: token("--surface"),
        primaryColor: token("--surface-selected"),
        primaryBorderColor: token("--border-strong"),
        primaryTextColor: token("--text"),
        secondaryColor: token("--lime-soft"),
        tertiaryColor: token("--surface-soft"),
        lineColor: token("--muted"),
        textColor: token("--text"),
      },
    });
    return mermaid;
  }).catch((error: unknown) => {
    loader = undefined;
    throw error;
  });
  return loader;
}

/**
 * The SVG is shown through an <img>, so nothing in it can run script or leak
 * styles into the page, and the page stays free of inline styles. Mermaid sizes
 * the SVG with width="100%"; an explicit size from the viewBox keeps its aspect.
 */
function toImageSource(svg: string) {
  const document = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = document.documentElement;
  if (root.nodeName !== "svg") throw new Error("diagram_render_failed");
  const [, , width, height] = (root.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  if (width > 0 && height > 0) {
    root.setAttribute("width", String(Math.ceil(width)));
    root.setAttribute("height", String(Math.ceil(height)));
  }
  root.removeAttribute("style");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(root))}`;
}

export function MermaidDiagram({ source }: { source: string }) {
  const [state, setState] = useState<{ status: "loading" | "ready" | "failed" | "oversized"; src?: string }>({ status: "loading" });
  const oversized = source.length > diagramSizeLimit;

  useEffect(() => {
    let cancelled = false;
    const id = `review-diagram-${++renderCount}`;
    if (oversized) {
      setState({ status: "oversized" });
      return;
    }
    setState({ status: "loading" });
    loadMermaid()
      .then(async (mermaid) => toImageSource((await mermaid.render(id, source)).svg))
      .then((src) => { if (!cancelled) setState({ status: "ready", src }); })
      .catch(() => {
        document.getElementById(id)?.remove();
        document.getElementById(`d${id}`)?.remove();
        if (!cancelled) setState({ status: "failed" });
      });
    return () => { cancelled = true; };
  }, [source, oversized]);

  return (
    <figure className="diagram" data-state={state.status}>
      {state.status === "ready" && <img className="diagram-image" src={state.src} alt="Diagram of the change. The source is below." />}
      {state.status === "loading" && <p className="subtle">Rendering diagram…</p>}
      {state.status === "oversized" && <>
        <p className="subtle diagram-note">This diagram is too large to draw ({source.length} characters). Showing the start of its source.</p>
        <pre className="code-block">{`${source.slice(0, diagramSizeLimit)}\n…`}</pre>
        <details><summary>Full diagram source</summary><pre className="code-block">{source}</pre></details>
      </>}
      {state.status === "failed" && <><p className="message error-message diagram-error" role="status">The diagram could not be rendered. Showing its source.</p><pre className="code-block">{source}</pre></>}
      {(state.status === "loading" || state.status === "ready") && <details><summary>Diagram source</summary><pre className="code-block">{source}</pre></details>}
    </figure>
  );
}
