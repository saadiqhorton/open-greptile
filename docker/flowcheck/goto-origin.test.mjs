import { describe, expect, it } from 'vitest';
import { validateFlow } from './steps-browser.mjs';

const flowWith = (path) => ({ id: 'goto-origin', mode: 'browser', steps: [{ kind: 'goto', path }] });
const APP = 'http://127.0.0.1:3000/';

describe('goto stays on the app origin', () => {
  it('accepts a path on the app', () => {
    expect(validateFlow({ flow: flowWith('/settings'), appUrl: APP, attempt: 1 })).toBeNull();
  });

  it('rejects a path that resolves to another origin', () => {
    expect(validateFlow({ flow: flowWith('/\\evil.example'), appUrl: APP, attempt: 1 })).toMatchObject({ index: 0 });
  });
});
