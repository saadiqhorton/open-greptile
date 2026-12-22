/**
 * Diagnostics must name the failing stage, the provider and the API error, and
 * must never print a secret. Everything the worker logs or stores about a
 * failure goes through here first.
 */

const secretVariables = [
  'WORKER_TOKEN',
  'GITHUB_WEBHOOK_SECRET',
  'GITHUB_PRIVATE_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_COMPATIBLE_API_KEY',
  'OPENCODE_API_KEY',
  'OPENCODE_GO_API_KEY',
  'EMBEDDING_API_KEY',
  'CONVEX_DEPLOY_KEY',
] as const;

/** Long enough to be a real secret; a two-character value would redact everything. */
const minimumSecretLength = 6;

export function redact(text: string, env: Record<string, string | undefined> = process.env, limit = 600) {
  let value = text.replace(/\r\n?/g, '\n');
  for (const name of secretVariables) {
    const secret = env[name];
    if (!secret || secret.length < minimumSecretLength) continue;
    value = value.split(secret).join(`[redacted ${name}]`);
  }
  // A GitHub installation token and a bearer header can reach a message through
  // an HTTP client or git; neither may be printed.
  value = value
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, '[redacted github token]')
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, '[redacted github token]')
    .replace(/(?:x-access-token|oauth2):[^\s@]+@/g, '$1:[redacted]@')
    .replace(/\b(Bearer|token|authorization)\b(\s*[:=]?\s*)[A-Za-z0-9._~+/=_-]{16,}/gi, '$1$2[redacted]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]');
  // One line per message: a stack trace's newlines make a log unreadable.
  value = value.split('\n').map((line) => line.trim()).filter(Boolean).join(' ');
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

/** The most useful message an unknown thrown value carries. */
export function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    const status = (error as { status?: unknown }).status;
    const message = error.message || error.name;
    return typeof status === 'number' ? `HTTP ${status}: ${message}` : message;
  }
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
