/**
 * Keeps a coordinator lease alive while a review runs. The lease lasts 90 s and is
 * renewed every 25 s, so one failed renewal (a network blip, a slow request) still
 * leaves time for the next. The review stops only when the lease is really gone: the
 * coordinator says the job changed (another claim, a cancel), or two renewals in a row
 * fail and the lease is about to expire. A single failure used to abort a 25-minute
 * review silently and start it over.
 */
export function leaseHeartbeat(
  renew: () => Promise<void>,
  onLost: (code: string) => void,
  intervalMs = 25_000,
): () => void {
  let missed = 0;
  let lost = false;
  const timer = setInterval(() => {
    if (lost) return;
    renew().then(() => { missed = 0; }, (error: unknown) => {
      if (lost) return;
      const code = typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : "request_failed";
      if (code === "job_changed" || ++missed >= 2) {
        lost = true;
        onLost(code);
      }
    });
  }, intervalMs);
  return () => clearInterval(timer);
}
