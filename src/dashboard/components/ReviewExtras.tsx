import type { Review } from "../api";
import { GithubEvidenceLink } from "./GithubEvidenceLink";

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
      {review.diagram && <details className="review-addon"><summary>Diagram source</summary><pre>{review.diagram}</pre></details>}
      {review.draftTests && <details className="review-addon"><summary>Draft tests</summary><pre>{review.draftTests}</pre></details>}
    </>
  );
}
