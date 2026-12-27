// Turns the sandbox container's proxy environment into a Playwright launch option.
// Chromium ignores HTTP_PROXY/HTTPS_PROXY on its own, so both browser runners (the driver and
// the scripted run-flow path) hand it the proxy explicitly. A malformed or unsafe value throws
// instead of launching a browser with no route through the egress proxy.
// Plain ESM. Imports only Node built-ins.

const PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
const BYPASS_KEYS = ['NO_PROXY', 'no_proxy'];
// The sandbox app runs on loopback inside the container, so loopback is always direct.
const LOOPBACK_BYPASS = ['localhost', '127.0.0.1', '::1'];
// Hostnames, IPs, CIDR ranges and leading-dot domains. Notably not "*", see below.
const BYPASS_ENTRY = /^[A-Za-z0-9.*:_[\]/-]+$/;

function invalid(reason) {
  // Never echo the value: a proxy URL can carry credentials or an internal hostname.
  return new Error(`invalid browser proxy configuration: ${reason}`);
}

function configuredProxy(env) {
  for (const key of PROXY_KEYS) {
    const raw = env[key];
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    // A blank variable is how the none and open modes state that no proxy exists.
    if (value === '') continue;
    return value;
  }
  return undefined;
}

function parseProxy(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('the proxy is not a URL');
  }
  if (url.protocol !== 'http:') throw invalid('only http proxies are supported');
  if (url.username !== '' || url.password !== '') throw invalid('embedded credentials are not supported');
  if (url.pathname !== '/' && url.pathname !== '') throw invalid('a proxy path is not supported');
  if (url.search !== '' || url.hash !== '') throw invalid('a proxy query is not supported');
  if (url.hostname === '') throw invalid('the proxy has no host');
  if (url.port === '') throw invalid('the proxy has no explicit port');
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid('the proxy port is not valid');
  return `http://${url.host}`;
}

function parseBypass(env) {
  const entries = [];
  for (const key of BYPASS_KEYS) {
    const raw = env[key];
    if (typeof raw !== 'string') continue;
    for (const part of raw.split(',')) {
      const entry = part.trim();
      if (entry === '') continue;
      // A wildcard would send every request around the proxy while the browser still starts.
      if (entry === '*') throw invalid('a wildcard NO_PROXY disables the proxy');
      if (!BYPASS_ENTRY.test(entry)) continue;
      if (!entries.some((seen) => seen.toLowerCase() === entry.toLowerCase())) entries.push(entry);
    }
  }
  for (const host of LOOPBACK_BYPASS) {
    if (!entries.some((seen) => seen.toLowerCase() === host)) entries.push(host);
  }
  return entries.join(',');
}

/**
 * Reads only the explicit proxy variables from `env` and returns the Playwright `proxy` launch
 * option, or undefined when the container states that it has no proxy. Throws on a malformed or
 * credential-bearing proxy URL so the browser never starts with an unintended direct route.
 */
export function browserProxyFromEnv(env = process.env) {
  const raw = configuredProxy(env);
  if (raw === undefined) return undefined;
  return { server: parseProxy(raw), bypass: parseBypass(env) };
}
