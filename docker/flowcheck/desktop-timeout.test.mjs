import { describe, expect, it } from 'vitest';
import { execTimeoutMs } from './steps-desktop.mjs';

describe('desktop command timeout', () => {
  it('keeps the base limit for ordinary commands', () => {
    expect(execTimeoutMs('xdotool', ['key', '--', 'Return'])).toBe(20000);
    expect(execTimeoutMs('import', ['-window', 'root', '/tmp/x.png'])).toBe(20000);
  });

  it('allows enough time to type the longest allowed text', () => {
    const longest = 'a'.repeat(500);
    const timeout = execTimeoutMs('xdotool', ['type', '--delay', '40', '--', longest]);
    // 500 characters at 40 ms each take 20 s on their own, so the limit must be above that.
    expect(timeout).toBeGreaterThan(500 * 40);
  });
});
