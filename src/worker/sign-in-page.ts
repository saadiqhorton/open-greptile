/**
 * The sign-in page, rendered by the worker because the dashboard bundle itself is
 * behind sign-in. It links the dashboard's own built stylesheet (tokens, DM Sans,
 * `.card`, `.button.primary`, `.message.error-message`), so it has no styles of its own
 * beyond the `.sign-in*` rules in `src/dashboard/styles.css`.
 */

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** The hashed stylesheet path from the built index.html, e.g. `/assets/index-Bp5P7kPP.css`. */
export function stylesheetFrom(indexHtml: string | undefined) {
  return indexHtml ? /href="(\/assets\/[\w-]+\.css)"/.exec(indexHtml)?.[1] : undefined;
}

export function signInPage(options: {
  stylesheet?: string;
  next: string;
  error?: string;
  /** Sign-in cannot work: show why instead of the form. */
  unavailable?: string;
  username?: string;
}) {
  const { stylesheet, next, error, unavailable, username } = options;
  const body = unavailable
    ? `<div class="message error-message" role="alert">${escapeHtml(unavailable)}</div>
        <p class="subtle sign-in-note">The dashboard stays closed until the worker's sign-in settings are fixed. The GitHub webhook keeps working.</p>`
    : `${error ? `<div class="message error-message" role="alert" id="sign-in-error">${escapeHtml(error)}</div>` : ''}
        <form class="sign-in-form" method="post" action="/login"${error ? ' aria-describedby="sign-in-error"' : ''}>
          <input type="hidden" name="next" value="${escapeHtml(next)}" />
          <label>Username<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="64" value="${escapeHtml(username ?? '')}"${username ? '' : ' autofocus'} /></label>
          <label>Password<input name="password" type="password" autocomplete="current-password" required maxlength="1024"${username ? ' autofocus' : ''} /></label>
          <button class="button primary" type="submit">Sign in</button>
        </form>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="theme-color" content="#0a0a0b" />
    <meta name="robots" content="noindex" />
    <title>Open Greptile · Sign in</title>
    ${stylesheet ? `<link rel="stylesheet" href="${escapeHtml(stylesheet)}" />` : ''}
  </head>
  <body>
    <main class="sign-in">
      <section class="card sign-in-card" aria-labelledby="sign-in-title">
        <div class="brand"><span class="brand-mark" aria-hidden="true"></span>Open Greptile</div>
        <h1 id="sign-in-title">Sign in to the review dashboard</h1>
        <p class="subtle">Review data stays with this instance. Only signed-in people can read findings or change settings.</p>
        ${body}
      </section>
    </main>
  </body>
</html>`;
}
