import { useEffect, useState } from "react";
import { errorMessage, update } from "../api";
import type { Finding, Job } from "../api";
import { findingReferences } from "../diff";
import { Markdown } from "./Markdown";

/** A finding, file or text selection picked in select-context mode; sent with the next question. */
export type ContextQuote = { label: string; text: string };

export function PRChat({ job, findings, findingIndex, initialPrompt, onOpenFinding, hidden, id, labelledBy, contextQuotes = [], onRemoveContext, onSent }: { job: Job; findings: Finding[]; findingIndex?: number; initialPrompt?: string; onOpenFinding?: (file: string, line: number) => void; hidden: boolean; id: string; labelledBy: string; contextQuotes?: ContextQuote[]; onRemoveContext?: (index: number) => void; onSent?: () => void }) {
  const [messages, setMessages] = useState<Array<{ role: "user" | "assistant"; content: string; demo?: boolean }>>([]);
  const [question, setQuestion] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => { if (initialPrompt) setQuestion(initialPrompt); }, [initialPrompt]);

  async function send(value = question) {
    const prompt = value.trim();
    if (!prompt || sending) return;
    const fullPrompt = [...contextQuotes.map((quote) => `Context from ${quote.label}:\n> ${quote.text.replace(/\n/g, "\n> ")}`), prompt].join("\n\n");
    const previous = messages;
    setQuestion("");
    setError("");
    setMessages([...previous, { role: "user", content: fullPrompt }]);
    setSending(true);
    try {
      const result = await update<{ answer: string; demo?: boolean }>(`/api/reviews/${encodeURIComponent(job.id)}/chat`, {
        // The worker bounds both: quoted context can make a sent question far longer than the typed one.
        question: fullPrompt.slice(0, 8_000),
        history: previous.slice(-8).map(({ role, content }) => ({ role, content: content.slice(0, 1_200) })),
        findingIndex,
      });
      setMessages((items) => [...items, { role: "assistant", content: result.answer, demo: result.demo }]);
      onSent?.();
    } catch (reason) {
      setError(errorMessage(reason));
      setMessages((items) => items.filter((item, index) => index !== items.length - 1));
      setQuestion(prompt);
    } finally {
      setSending(false);
    }
  }

  const prompts = findingIndex === undefined
    ? ["Walk me through this PR", "What should I fix first?", "What did the checks miss?"]
    : ["Why is this a bug?", "Show me the safest fix", "What tests should cover it?"];

  return (
    <section className="chat-view" id={id} role="tabpanel" aria-labelledby={labelledBy} tabIndex={0} hidden={hidden}>
      <div className="feature-view-heading"><div><span className="eyebrow">REVIEW CONTEXT · {job.owner}/{job.repo}#{job.number}</span><h3>Chat with this PR</h3><p>Ask about the diff, review findings, or surrounding code. Requests use your configured review provider; source code never goes through Convex.</p></div><span className="badge">{findingIndex === undefined ? "Full PR" : "Finding context"}</span></div>
      {findingIndex !== undefined && findings[findingIndex] && <div className="chat-context"><strong>{findings[findingIndex].title}</strong><code>{findings[findingIndex].path}:{findings[findingIndex].line}</code></div>}
      {contextQuotes.length > 0 && <ul className="chat-quotes" aria-label="Chat context">{contextQuotes.map((quote, index) => <li key={`${quote.label}-${index}`}><span><strong>{quote.label}</strong><button className="text-action" type="button" onClick={() => onRemoveContext?.(index)}>Remove</button></span><blockquote>{quote.text}</blockquote></li>)}</ul>}
      <div className="chat-transcript" aria-live="polite">
        {!messages.length && <div className="chat-welcome"><span className="select-state-mark" aria-hidden="true">AI</span><strong>Ask a question about this change</strong><p>Answers use this PR’s diff, review, and repository context.</p></div>}
        {messages.map((message, index) => {
          const references = message.role === "assistant" ? findingReferences(message.content, findings) : [];
          return <article className={`chat-message ${message.role}`} key={`${message.role}-${index}`}>
            <span>{message.role === "user" ? "You" : "Review agent"}{message.demo ? " · demo fixture" : ""}</span>
            {message.role === "assistant" ? <Markdown className="chat-answer" source={message.content} /> : <p>{message.content}</p>}
            {references.length > 0 && onOpenFinding && <div className="chat-finding-links">
              <span className="chat-finding-label">Jump to the diff</span>
              {references.map((reference) => <button className="chat-finding-link" key={reference.index} type="button" onClick={() => onOpenFinding(reference.path, reference.line)}>{reference.path}:{reference.line}</button>)}
            </div>}
          </article>;
        })}
        {sending && <div className="chat-message assistant"><span>Review agent</span><p className="subtle">Reading the PR context…</p></div>}
      </div>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {!messages.length && <div className="chat-prompts">{prompts.map((prompt) => <button type="button" className="button secondary" key={prompt} onClick={() => void send(prompt)} disabled={sending}>{prompt}</button>)}</div>}
      <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <label className="sr-only" htmlFor={`pr-chat-${job.id}`}>Ask about this pull request</label>
        <textarea id={`pr-chat-${job.id}`} rows={3} maxLength={1500} value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="Ask about this pull request…" />
        <button className="button primary" type="submit" disabled={!question.trim() || sending}>{sending ? "Sending…" : "Ask"}</button>
      </form>
    </section>
  );
}
