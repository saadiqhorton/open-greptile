/**
 * The account pages (sign in, first-run setup, change password), rendered by the
 * worker because the dashboard bundle itself is behind sign-in. They link the
 * dashboard's own built stylesheet (tokens, DM Sans, `.card`, `.button.primary`,
 * `.message`), so they have no styles of their own beyond the `.sign-in*` rules in
 * `src/dashboard/styles.css`. Nothing here ever echoes a password or the setup code.
 */
import { minPasswordLength } from './auth.ts';

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** The hashed stylesheet path from the built index.html, e.g. `/assets/index-Bp5P7kPP.css`. */
export function stylesheetFrom(indexHtml: string | undefined) {
  return indexHtml ? /href="(\/assets\/[\w-]+\.css)"/.exec(indexHtml)?.[1] : undefined;
}

export type PageMessage = { tone: 'error' | 'success'; text: string };

const passwordRule = `At least ${minPasswordLength} characters.`;

function message(note: PageMessage | undefined) {
  if (!note) return '';
  return note.tone === 'error'
    ? `<div class="message error-message" role="alert" id="form-message">${escapeHtml(note.text)}</div>`
    : `<div class="message success-message" role="status" id="form-message">${escapeHtml(note.text)}</div>`;
}

function field(label: string, input: string, hint?: { id: string; text: string }) {
  return `<label>${label}${input}${hint ? `<span class="sign-in-hint" id="${hint.id}">${escapeHtml(hint.text)}</span>` : ''}</label>`;
}

function shell(options: { stylesheet?: string; title: string; heading: string; intro: string; body: string }) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="theme-color" content="#0a0a0b" />
    <meta name="robots" content="noindex" />
    <title>Open Greptile · ${escapeHtml(options.title)}</title>
    ${options.stylesheet ? `<link rel="stylesheet" href="${escapeHtml(options.stylesheet)}" />` : ''}
  </head>
  <body>
    <main class="sign-in">
      <section class="card sign-in-card" aria-labelledby="sign-in-title">
        <div class="brand"><span class="brand-mark" aria-hidden="true"></span>Open Greptile</div>
        <h1 id="sign-in-title">${escapeHtml(options.heading)}</h1>
        <p class="subtle">${escapeHtml(options.intro)}</p>
        ${options.body}
      </section>
    </main>
  </body>
</html>`;
}

const describedBy = (note: PageMessage | undefined) => note ? ' aria-describedby="form-message"' : '';

export function signInPage(options: { stylesheet?: string; next: string; message?: PageMessage; username?: string }) {
  const { next, username } = options;
  return shell({
    stylesheet: options.stylesheet, title: 'Sign in', heading: 'Sign in to the review dashboard',
    intro: 'Review data stays with this instance. Only signed-in people can read findings or change settings.',
    body: `${message(options.message)}
        <form class="sign-in-form" method="post" action="/login"${describedBy(options.message)}>
          <input type="hidden" name="next" value="${escapeHtml(next)}" />
          ${field('Username', `<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="64" value="${escapeHtml(username ?? '')}"${username ? '' : ' autofocus'} />`)}
          ${field('Password', `<input name="password" type="password" autocomplete="current-password" required maxlength="1024"${username ? ' autofocus' : ''} />`)}
          <button class="button primary" type="submit">Sign in</button>
        </form>`,
  });
}

/** First run: no account exists yet. The code field is never pre-filled. */
export function setupPage(options: { stylesheet?: string; next: string; message?: PageMessage; username?: string; expired?: boolean }) {
  const { next, username } = options;
  if (options.expired) {
    return shell({
      stylesheet: options.stylesheet, title: 'Create your account', heading: 'The setup code has expired',
      intro: 'A setup code works once, for one hour after the worker starts.',
      body: `<div class="message error-message" role="alert">Restart the worker to print a new setup code in its log, then reload this page.</div>`,
    });
  }
  return shell({
    stylesheet: options.stylesheet, title: 'Create your account', heading: 'Create your account',
    intro: 'This dashboard has no account yet. The setup code is printed in the worker log when it starts; it proves you run this worker.',
    body: `${message(options.message)}
        <form class="sign-in-form" method="post" action="/setup"${describedBy(options.message)}>
          <input type="hidden" name="next" value="${escapeHtml(next)}" />
          ${field('Setup code', '<input name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" required maxlength="32" placeholder="XXXX-XXXX-XXXX" aria-describedby="code-hint" autofocus />', { id: 'code-hint', text: 'From the worker log: "Dashboard setup code".' })}
          ${field('Username', `<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="64" value="${escapeHtml(username ?? '')}" />`)}
          ${field('Password', `<input name="password" type="password" autocomplete="new-password" required minlength="${minPasswordLength}" maxlength="1024" aria-describedby="password-rule" />`, { id: 'password-rule', text: passwordRule })}
          ${field('Confirm password', `<input name="confirm" type="password" autocomplete="new-password" required minlength="${minPasswordLength}" maxlength="1024" />`)}
          <button class="button primary" type="submit">Create account</button>
        </form>`,
  });
}

export function changePasswordPage(options: { stylesheet?: string; username: string; message?: PageMessage; managedByEnv?: boolean }) {
  const back = '<a class="button sign-in-back" href="/">Back to the dashboard</a>';
  if (options.managedByEnv) {
    return shell({
      stylesheet: options.stylesheet, title: 'Change password', heading: 'Change password',
      intro: `Signed in as ${options.username}.`,
      body: `<div class="message" role="status">This account is set by the DASHBOARD_USERNAME, DASHBOARD_PASSWORD_HASH and DASHBOARD_SESSION_SECRET variables, so its password is changed there, not here.</div>${back}`,
    });
  }
  return shell({
    stylesheet: options.stylesheet, title: 'Change password', heading: 'Change password',
    intro: `Signed in as ${options.username}. Changing the password signs out every other session.`,
    body: `${message(options.message)}
        <form class="sign-in-form" method="post" action="/account/password"${describedBy(options.message)}>
          <input type="hidden" name="username" autocomplete="username" value="${escapeHtml(options.username)}" />
          ${field('Current password', '<input name="current" type="password" autocomplete="current-password" required maxlength="1024" autofocus />')}
          ${field('New password', `<input name="password" type="password" autocomplete="new-password" required minlength="${minPasswordLength}" maxlength="1024" aria-describedby="password-rule" />`, { id: 'password-rule', text: passwordRule })}
          ${field('Confirm new password', `<input name="confirm" type="password" autocomplete="new-password" required minlength="${minPasswordLength}" maxlength="1024" />`)}
          <button class="button primary" type="submit">Change password</button>
        </form>
        ${back}`,
  });
}

/**
 * After a GitHub redirect: says what happened, then returns to the Setup page. The
 * return is a navigation started by this page (same-site), so the SameSite=Strict
 * session cookie is sent again.
 */
export function noticePage(options: { stylesheet?: string; heading: string; message: PageMessage; next: string }) {
  const page = shell({
    stylesheet: options.stylesheet, title: 'Setup', heading: options.heading,
    intro: 'Returning to the Setup page.',
    body: `${message(options.message)}<a class="button primary sign-in-back" href="${escapeHtml(options.next)}">Continue setup</a>`,
  });
  return page.replace('<meta name="robots" content="noindex" />', `<meta name="robots" content="noindex" />\n    <meta http-equiv="refresh" content="2;url=${escapeHtml(options.next)}" />`);
}

export function unavailablePage(options: { stylesheet?: string; reason: string }) {
  return shell({
    stylesheet: options.stylesheet, title: 'Sign in', heading: 'Sign-in is not available',
    intro: 'The dashboard stays closed until the worker\'s sign-in settings are fixed. The GitHub webhook keeps working.',
    body: `<div class="message error-message" role="alert">${escapeHtml(options.reason)}</div>`,
  });
}
