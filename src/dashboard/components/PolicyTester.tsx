import { useState } from "react";
import type { FormEvent } from "react";
import { errorMessage, update } from "../api";
import type { PolicyPreview, RepositorySettings } from "../api";

const sampleDiff = `diff --git a/src/orders/reconcile.ts b/src/orders/reconcile.ts
index 9f2f465..2dd2abe 100644
--- a/src/orders/reconcile.ts
+++ b/src/orders/reconcile.ts
@@ -18,7 +18,9 @@ export async function reconcileOrder(order: Order, pay: PaymentClient) {
-  const charge = await pay.charge({ amount: total, idempotencyKey: order.id });
+  const amount = total * 0.0725;
+  const charge = await pay.charge({ amount, idempotencyKey: \`\${order.id}:\${order.attempt}\` });
   await recordSettlement({ orderId: order.id, amount: total, chargeId: charge.id });`;

const key = (repository: RepositorySettings) => `${repository.owner}/${repository.repo}`;

/**
 * The rule tester (P2-06). It shows what the current `.opengreptile/` policy would
 * post for a sample diff: the rules in force, the minimum severity per file, the
 * comment settings, and a posted finding exactly as GitHub would receive it.
 */
export function PolicyTester({ repositories }: { repositories: RepositorySettings[] }) {
  const [repository, setRepository] = useState(() => (repositories[0] ? key(repositories[0]) : ""));
  const [diff, setDiff] = useState(sampleDiff);
  const [preview, setPreview] = useState<PolicyPreview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const [owner, repo] = repository.split("/");
    setBusy(true);
    setError("");
    try {
      setPreview(await update<PolicyPreview>("/api/policy/preview", { owner, repo, diff }));
    } catch (reason) {
      setPreview(undefined);
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  const posted = preview?.samples.find((sample) => sample.posted);
  return (
    <>
      <form className="policy-tester" onSubmit={(event) => void run(event)}>
        <label>Repository
          <select value={repository} onChange={(event) => setRepository(event.target.value)} required>
            {repositories.length === 0 && <option value="">No reviewed repository yet</option>}
            {repositories.map((item) => <option key={key(item)} value={key(item)}>{key(item)}</option>)}
          </select>
        </label>
        <label>Sample diff
          <textarea rows={7} value={diff} spellCheck={false} onChange={(event) => setDiff(event.target.value)} />
        </label>
        <button className="button secondary" type="submit" disabled={busy || !repository}>{busy ? "Testing…" : "Test this diff"}</button>
      </form>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {preview && (
        <div className="policy-preview" role="region" aria-label="What would be posted">
          <p className="policy-summary">
            <span>{preview.files.length ? preview.files.join(", ") : "No changed file in this diff"}</span>
            <span>Minimum severity {preview.files.map((file) => preview.minimumSeverity[file]).join(", ") || "P2"}</span>
            <span>Comment types {preview.commentTypes.join(", ")}</span>
            <span>Nitpicks {preview.nitpickLimit === "unlimited" ? "unlimited" : preview.nitpickLimit}</span>
          </p>
          <ul className="policy-rules">
            {preview.rules.length
              ? preview.rules.map((rule) => <li key={rule.path + rule.content}>{rule.content} <span className="policy-rule-scope">{rule.appliesTo.join(", ")}</span></li>)
              : <li>No structured rule applies to this diff.</li>}
          </ul>
          <ul className="policy-samples">
            {preview.samples.map((sample) => (
              <li key={`${sample.severity}-${sample.category}-${sample.nitpick}`}>
                <span className="badge" data-tone={sample.posted ? "success" : "neutral"}>{sample.posted ? "Posted" : "Filtered"}</span>
                <span className="mono">{sample.severity} · {sample.category}{sample.nitpick ? " · nitpick" : ""}</span>
                {!sample.posted && <span>{sample.reason}</span>}
              </li>
            ))}
          </ul>
          {posted?.comment && <pre className="policy-comment">{posted.comment}</pre>}
        </div>
      )}
    </>
  );
}
