import { describe, expect, it } from 'vitest';
import { browserProxyFromEnv } from '../../../docker/flowcheck/browser-proxy.mjs';

/** The environment the allowlist container gets from the egress lease. */
const RESTRICTED_ENV = {
  HTTP_PROXY: 'http://flowcheck-proxy-7f3c9a:3128',
  HTTPS_PROXY: 'http://flowcheck-proxy-7f3c9a:3128',
  NO_PROXY: 'localhost,127.0.0.1',
  NODE_USE_ENV_PROXY: '1',
};

describe('browserProxyFromEnv', () => {
  it('returns undefined when the container declares no proxy, as none and open modes do', () => {
    expect(
      browserProxyFromEnv({
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        NO_PROXY: 'example.com',
        NODE_USE_ENV_PROXY: '0',
      }),
    ).toBeUndefined();
    expect(browserProxyFromEnv({})).toBeUndefined();
  });

  it('reads only the proxy variables and ignores everything else in the environment', () => {
    const env = { PATH: '/usr/bin', HOME: '/home/pwuser', FLOWCHECK_MODE: 'driver', GITHUB_TOKEN: 'secret-token' };
    expect(browserProxyFromEnv(env)).toBeUndefined();
    expect(browserProxyFromEnv({ ...env, HTTPS_PROXY: RESTRICTED_ENV.HTTPS_PROXY })).toEqual({
      server: 'http://flowcheck-proxy-7f3c9a:3128',
      bypass: 'localhost,127.0.0.1,::1',
    });
  });

  it('turns the lease proxy into a Playwright option that keeps loopback direct', () => {
    const proxy = browserProxyFromEnv(RESTRICTED_ENV);
    expect(proxy).toEqual({ server: 'http://flowcheck-proxy-7f3c9a:3128', bypass: 'localhost,127.0.0.1,::1' });
  });

  it('adds loopback bypass even when NO_PROXY omits it or names other hosts', () => {
    const proxy = browserProxyFromEnv({ HTTPS_PROXY: 'http://proxy.internal:3128', NO_PROXY: '.example.com,10.0.0.0/8' });
    expect(proxy?.bypass).toBe('.example.com,10.0.0.0/8,localhost,127.0.0.1,::1');
  });

  it('keeps NO_PROXY entries once across cases and prefers the https variable', () => {
    const proxy = browserProxyFromEnv({
      HTTP_PROXY: 'http://plain.internal:8080',
      HTTPS_PROXY: 'http://secure.internal:3128',
      NO_PROXY: 'localhost,EXAMPLE.com',
      no_proxy: 'example.com,127.0.0.1,*.internal',
    });
    expect(proxy).toEqual({
      server: 'http://secure.internal:3128',
      bypass: 'localhost,EXAMPLE.com,127.0.0.1,*.internal,::1',
    });
  });

  it('falls back to HTTP_PROXY and to a lowercase variable when the uppercase one is blank', () => {
    expect(browserProxyFromEnv({ HTTP_PROXY: 'http://plain.internal:8080' })?.server).toBe('http://plain.internal:8080');
    expect(browserProxyFromEnv({ HTTPS_PROXY: '', https_proxy: 'http://lower.internal:3128' })?.server).toBe(
      'http://lower.internal:3128',
    );
  });

  it.each([
    ['a bare host without a scheme', 'proxy.internal:3128'],
    ['something that is not a URL', 'not a proxy'],
    ['a non-http scheme', 'socks5://proxy.internal:1080'],
    ['a missing port', 'http://proxy.internal'],
    ['a port out of range', 'http://proxy.internal:70000'],
    ['a path', 'http://proxy.internal:3128/forward'],
    ['embedded credentials', 'http://user:hunter2@proxy.internal:3128'],
  ])('refuses %s instead of launching without a proxy', (_label, value) => {
    expect(() => browserProxyFromEnv({ HTTPS_PROXY: value })).toThrow(/invalid browser proxy configuration/);
  });

  it('never puts the rejected proxy value in the error message', () => {
    let message = '';
    try {
      browserProxyFromEnv({ HTTPS_PROXY: 'http://deploy:hunter2@proxy.internal:3128' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('proxy.internal');
  });

  it('treats a wildcard NO_PROXY as a misconfiguration rather than bypassing the proxy', () => {
    expect(() => browserProxyFromEnv({ HTTPS_PROXY: 'http://proxy.internal:3128', NO_PROXY: '*' })).toThrow(
      /wildcard/,
    );
    expect(() => browserProxyFromEnv({ HTTPS_PROXY: 'http://proxy.internal:3128', NO_PROXY: 'a.example,*' })).toThrow(
      /wildcard/,
    );
  });

  it('does not throw on an unusable bypass entry and keeps the loopback bypass', () => {
    const proxy = browserProxyFromEnv({ HTTPS_PROXY: 'http://proxy.internal:3128', NO_PROXY: 'bad entry!,ok.example' });
    expect(proxy?.bypass).toBe('ok.example,localhost,127.0.0.1,::1');
  });
});
