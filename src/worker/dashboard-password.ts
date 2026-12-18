/**
 * Prints an scrypt hash for DASHBOARD_PASSWORD_HASH. The password is read from the
 * terminal without echo (asked twice), or from stdin when piped; it is never printed.
 *
 *   npm run dashboard:password
 *   printf '%s' "$PASSWORD" | npm run --silent dashboard:password
 */
import { hashPassword, PasswordPolicyError } from './auth.ts';

function readHidden(prompt: string) {
  return new Promise<string>((resolveInput, reject) => {
    const input = process.stdin;
    let value = '';
    process.stderr.write(prompt);
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stderr.write('\n');
          return resolveInput(value);
        }
        if (char === '\u0003') {
          input.setRawMode(false);
          process.stderr.write('\n');
          return reject(new Error('Cancelled.'));
        }
        if (char === '\u007f' || char === '\b') value = [...value].slice(0, -1).join('');
        else value += char;
      }
    };
    input.on('data', onData);
  });
}

async function readPiped() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

try {
  let password: string;
  if (process.stdin.isTTY) {
    password = await readHidden('Dashboard password (at least 8 characters): ');
    const again = await readHidden('Repeat it: ');
    if (password !== again) throw new PasswordPolicyError('The two passwords differ.');
  } else {
    password = await readPiped();
  }
  process.stdout.write(await hashPassword(password) + '\n');
  process.stderr.write('Put this line in .env as DASHBOARD_PASSWORD_HASH=<hash>. It is a hash, not the password.\n');
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
