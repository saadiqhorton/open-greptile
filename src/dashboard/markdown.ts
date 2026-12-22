import createDOMPurify from "dompurify";
import { Marked } from "marked";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import typescript from "highlight.js/lib/languages/typescript";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("go", go);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("python", python);
hljs.registerLanguage("typescript", typescript);

const autoLanguages = ["typescript", "javascript", "python", "go", "bash", "json", "diff"];

/**
 * Model output is formatted only under these limits. Parsing and sanitizing is roughly linear in
 * length, but the cost that matters is the number of elements: 50k `<b>` tags took 8.6 s of
 * main-thread time on the reviewer's machine and 45 s on the slowest one measured here, so both the
 * size and a cheap proxy for the element count are capped. Longer output is shown as source instead.
 */
export const markdownSizeLimit = 20_000;
export const markdownTagLimit = 3_000;
/** How much raw text the capped view shows before its "show all" control. */
export const markdownPreviewLimit = 4_000;

export function markdownIsOversized(source: string) {
  if (source.length > markdownSizeLimit) return true;
  for (let index = source.indexOf("<"), tags = 0; index !== -1; index = source.indexOf("<", index + 1)) {
    if (++tags > markdownTagLimit) return true;
  }
  return false;
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Highlights code. hljs escapes its input, so the result is safe HTML. */
export function highlight(source: string, language?: string): { html: string; language?: string } {
  const lang = language?.trim().toLowerCase();
  if (lang && hljs.getLanguage(lang)) {
    return { html: hljs.highlight(source, { language: lang, ignoreIllegals: true }).value, language: lang };
  }
  if (lang) return { html: escapeHtml(source) };
  const result = hljs.highlightAuto(source, autoLanguages);
  return { html: result.value, language: result.language };
}

const marked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code({ text, lang }) {
      const { html, language } = highlight(text, lang?.split(/\s/)[0]);
      return `<pre class="code-block"><code class="hljs${language ? ` language-${language}` : ""}">${html}</code></pre>\n`;
    },
  },
});

// A private instance, so mermaid's own use of DOMPurify can't add or clear our hooks.
let purifier: ReturnType<typeof createDOMPurify> | undefined;
function getPurifier() {
  if (purifier) return purifier;
  purifier = createDOMPurify(window);
  purifier.addHook("afterSanitizeAttributes", (node) => {
    // Model output must not borrow dashboard classes (`side-nav`, `sr-only`, `button primary`, ...) to restyle,
    // hide or imitate parts of the page. Only the classes the renderer itself emits survive.
    if (node.hasAttribute("class")) {
      const kept = (node.getAttribute("class") ?? "").split(/\s+/).filter((name) => /^(?:code-block|hljs(?:-[\w-]+)?|language-[\w-]+)$/.test(name));
      if (kept.length) node.setAttribute("class", kept.join(" "));
      else node.removeAttribute("class");
    }
    if (node.tagName === "A" && node.hasAttribute("href")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
    // Only GitHub-hosted screenshots are allowed in PR descriptions and comments;
    // any other image is removed, so untrusted text cannot beacon to another host.
    if (node.tagName === "IMG") {
      const src = safeGithubImageUrl(node.getAttribute("src") ?? "");
      if (!src) {
        node.remove();
        return;
      }
      node.setAttribute("src", src);
      node.setAttribute("loading", "lazy");
      node.setAttribute("decoding", "async");
      node.setAttribute("referrerpolicy", "no-referrer");
    }
  });
  return purifier;
}

/** Accepts only HTTPS images hosted by GitHub, including pasted screenshot attachments. */
export function safeGithubImageUrl(value: string): string | undefined {
  try {
    const url = new URL(value, "https://github.com");
    if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
    const host = url.hostname.toLowerCase();
    const githubPage = host === "github.com" || host === "www.github.com";
    if (githubPage) {
      const attachment = /^\/(?:user-attachments\/assets\/[^/]+|[^/]+\/[^/]+\/assets\/[^/]+)(?:\/|$)/.test(url.pathname);
      return attachment ? url.href : undefined;
    }
    return /^(?:[a-z0-9-]+\.)+githubusercontent\.com$/.test(host) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const forbiddenTags = ["style", "picture", "video", "audio", "source", "track", "iframe", "object", "embed", "form", "input", "button", "textarea", "select", "svg", "math", "template", "marquee", "blink", "canvas", "dialog", "slot", "noscript"];
const forbiddenAttrs = ["style", "id", "name", "srcset", "background"];

/**
 * Model output is untrusted. Scripts, event handlers, styles, forms, embeds and
 * images are removed (images could beacon review content to another host), and
 * links keep only http(s), mailto and in-page targets.
 */
export function sanitizeHtml(html: string) {
  return getPurifier().sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [...forbiddenTags, "img"],
    FORBID_ATTR: forbiddenAttrs,
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#)/i,
  });
}

/** PR descriptions and GitHub comments may show screenshots hosted by GitHub itself. */
export function sanitizeGithubHtml(html: string) {
  return getPurifier().sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: forbiddenTags,
    FORBID_ATTR: forbiddenAttrs,
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#)/i,
  });
}

export function renderMarkdown(source: string) {
  try {
    return sanitizeHtml(marked.parse(source, { async: false }));
  } catch {
    // Pathological input (for example thousands of nested quotes) can exhaust the stack in the parser.
    // Show it as plain text instead of letting a render error unmount the whole dashboard.
    return `<pre class="code-block">${escapeHtml(source)}</pre>`;
  }
}

export function renderGithubMarkdown(source: string) {
  try {
    return sanitizeGithubHtml(marked.parse(source, { async: false }));
  } catch {
    return `<pre class="code-block">${escapeHtml(source)}</pre>`;
  }
}
