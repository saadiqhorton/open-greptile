import type { Review } from "../api";
import { GithubEvidenceLink } from "./GithubEvidenceLink";
import { HighlightedCode } from "./Markdown";
import { MermaidDiagram } from "./MermaidDiagram";

export function ReviewExtras({ review }: { review: Review }) {
  return (
    <>
      {!!review.unresolved?.length && (
        <section className="review-addon">
          <h4>Unresolved from earlier reviews</h4>
          <ul className="evidence-list">
            {review.unresolved.map((item) => (
              <li key={item.url}><GithubEvidenceLink title={item.title} url={item.url} /><code>{item.path}</code></li>
            ))}
          </ul>
        </section>
      )}
      {review.diagram && <section className="review-addon review-diagram"><h4>Change diagram</h4><MermaidDiagram source={review.diagram} /></section>}
      {review.draftTests && <details className="review-addon review-draft-tests"><summary>Draft tests</summary><HighlightedCode source={review.draftTests} /></details>}
    </>
  );
}
