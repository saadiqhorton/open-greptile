import { describe, expect, it } from 'vitest';
import {
  applyFlowcheckOverrides, FlowcheckConfigError, flowcheckOverridesSchema, parseFlowcheckConfig, parseFlowcheckConfigText,
} from './config.ts';

const validEnabled = {
  enabled: true,
  setup: {
    install: 'npm ci',
    start: 'npm run dev',
    readyUrl: 'http://localhost:3000',
    readyTimeoutSeconds: 60,
  },
  seed: 'npm run db:seed',
  env: { NODE_ENV: 'test', API_BASE: 'https://api.example.com' },
  network: 'allowlist',
  allowedDomains: ['api.example.com', '*.example.com'],
  timeoutSeconds: 1200,
  maxFlows: 5,
  maxParallel: 2,
  maxAttempts: 3,
  tailnet: { authKeyEnv: 'TS_AUTH_KEY' },
};

function rejectWith(input: unknown, message: string) {
  let caught: unknown;
  try {
    parseFlowcheckConfig(input);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(FlowcheckConfigError);
  expect((caught as Error).message).toBe(message);
}

describe('parseFlowcheckConfig defaults', () => {
  it('applies defaults when enabled is false and setup is missing', () => {
    const config = parseFlowcheckConfig({ enabled: false });
    expect(config).toEqual({
      enabled: false,
      setup: { start: '', readyUrl: '', readyTimeoutSeconds: 120 },
      env: {},
      network: 'none',
      allowedDomains: [],
      timeoutSeconds: 900,
      maxFlows: 10,
      maxParallel: 3,
      maxAttempts: 2,
    });
  });

  it('is on by default and keeps the setup block as written', () => {
    const config = parseFlowcheckConfig({ setup: { start: 'npm start', readyUrl: 'http://x.test' } });
    expect(config.enabled).toBe(true);
    expect(config.setup).toEqual({
      start: 'npm start',
      readyUrl: 'http://x.test',
      readyTimeoutSeconds: 120,
    });
  });
});

describe('parseFlowcheckConfig valid config', () => {
  it('accepts a full enabled config and keeps every value', () => {
    expect(parseFlowcheckConfig(validEnabled)).toEqual(validEnabled);
  });
});

describe('parseFlowcheckConfig rejections', () => {
  it('rejects a missing setup unless enabled is false', () => {
    rejectWith({ enabled: true }, 'setup is required unless enabled is false');
    rejectWith({}, 'setup is required unless enabled is false');
  });

  it('rejects a non-http readyUrl', () => {
    rejectWith(
      { ...validEnabled, setup: { ...validEnabled.setup, readyUrl: 'ftp://localhost/app' } },
      'setup.readyUrl must be an http or https URL',
    );
    rejectWith(
      { ...validEnabled, setup: { ...validEnabled.setup, readyUrl: 'not a url' } },
      'setup.readyUrl must be an http or https URL',
    );
  });

  it('rejects an empty start when enabled', () => {
    rejectWith(
      { ...validEnabled, setup: { ...validEnabled.setup, start: '' } },
      'setup.start is required unless enabled is false',
    );
  });

  it('rejects reserved env names', () => {
    rejectWith({ env: { PATH: '/bin' } }, 'env.PATH is reserved');
    rejectWith({ env: { HOME: '/root' } }, 'env.HOME is reserved');
    rejectWith({ env: { HOSTNAME: 'box' } }, 'env.HOSTNAME is reserved');
    rejectWith({ env: { FLOWCHECK_SECRET: 'x' } }, 'env.FLOWCHECK_SECRET is reserved');
    rejectWith({ env: { GIT_DIR: 'x' } }, 'env.GIT_DIR is reserved');
    rejectWith({ env: { LD_PRELOAD: 'x' } }, 'env.LD_PRELOAD is reserved');
    rejectWith({ env: { DOCKER_HOST: 'x' } }, 'env.DOCKER_HOST is reserved');
  });

  it('rejects an env value with a newline and does not echo the value', () => {
    let caught: unknown;
    try {
      parseFlowcheckConfig({ env: { API_KEY: 'SECRETVALUE\nINJECTED=1' } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FlowcheckConfigError);
    expect((caught as Error).message).toBe('env.API_KEY must not contain newline characters');
    expect((caught as Error).message).not.toContain('SECRETVALUE');
  });

  it('rejects an env key with a bad name', () => {
    rejectWith({ env: { lower_case: 'x' } }, 'env.lower_case has an invalid name');
  });

  it('rejects more than 50 env entries', () => {
    const env: Record<string, string> = {};
    for (let i = 0; i < 51; i++) env[`VAR_${i}`] = 'x';
    rejectWith({ env }, 'env must have at most 50 entries');
  });

  it('rejects too many allowed domains', () => {
    const allowedDomains = Array.from({ length: 101 }, (_, i) => `h${i}.example.com`);
    rejectWith({ allowedDomains }, 'allowedDomains must have at most 100 entries');
  });

  it('rejects domains with a scheme, port, path or uppercase letters', () => {
    rejectWith({ allowedDomains: ['https://api.example.com'] }, 'allowedDomains.0 must be a lowercase hostname or *.hostname with no scheme, port or path');
    rejectWith({ allowedDomains: ['api.example.com:443'] }, 'allowedDomains.0 must be a lowercase hostname or *.hostname with no scheme, port or path');
    rejectWith({ allowedDomains: ['example.com/x'] }, 'allowedDomains.0 must be a lowercase hostname or *.hostname with no scheme, port or path');
    rejectWith({ allowedDomains: ['API.example.com'] }, 'allowedDomains.0 must be a lowercase hostname or *.hostname with no scheme, port or path');
  });

  it('rejects timeoutSeconds out of range', () => {
    rejectWith({ timeoutSeconds: 59 }, 'timeoutSeconds must be an integer from 60 to 3600');
    rejectWith({ timeoutSeconds: 3601 }, 'timeoutSeconds must be an integer from 60 to 3600');
  });

  it('rejects maxFlows, maxParallel and maxAttempts out of range', () => {
    rejectWith({ maxFlows: 26 }, 'maxFlows must be an integer from 1 to 25');
    rejectWith({ maxParallel: 9 }, 'maxParallel must be an integer from 1 to 8');
    rejectWith({ maxAttempts: 0 }, 'maxAttempts must be an integer from 1 to 3');
  });

  it('rejects an unknown root key', () => {
    rejectWith({ enabled: false, extra: true }, 'extra is not a known field');
  });

  it('rejects an unknown key inside setup', () => {
    rejectWith(
      { ...validEnabled, setup: { ...validEnabled.setup, command: 'x' } },
      'setup.command is not a known field',
    );
  });

  it('rejects an unknown network mode', () => {
    rejectWith({ network: 'internet' }, 'network must be one of none, allowlist, open');
  });
});

describe('parseFlowcheckConfigText', () => {
  it('parses valid JSON text', () => {
    expect(parseFlowcheckConfigText('{"enabled": false}').enabled).toBe(false);
  });

  it('throws invalid JSON for malformed text', () => {
    expect(() => parseFlowcheckConfigText('{"enabled": ')).toThrow(FlowcheckConfigError);
    expect(() => parseFlowcheckConfigText('{"enabled": ')).toThrow('invalid JSON');
  });

  it('validates the parsed object', () => {
    expect(() => parseFlowcheckConfigText('{"timeoutSeconds": 5}')).toThrow(
      'timeoutSeconds must be an integer from 60 to 3600',
    );
  });
});

describe('flowcheckOverridesSchema', () => {
  it('treats blank text as not set and trims the rest', () => {
    expect(flowcheckOverridesSchema.parse({ install: '  ', start: ' npm start ', readyUrl: '' })).toEqual({ start: 'npm start' });
  });

  it('rejects a ready URL that is not http or https, an unknown network and an unknown field', () => {
    expect(flowcheckOverridesSchema.safeParse({ readyUrl: 'ftp://x.test' }).success).toBe(false);
    expect(flowcheckOverridesSchema.safeParse({ network: 'tailnet' }).success).toBe(false);
    expect(flowcheckOverridesSchema.safeParse({ seed: 'npm run seed' }).success).toBe(false);
    expect(flowcheckOverridesSchema.safeParse({ allowedDomains: ['https://x.test'] }).success).toBe(false);
  });
});

describe('applyFlowcheckOverrides', () => {
  it('builds a valid config from the dashboard alone', () => {
    const config = parseFlowcheckConfig(applyFlowcheckOverrides({}, { start: 'npm start', readyUrl: 'http://127.0.0.1:3000' }));
    expect(config.enabled).toBe(true);
    expect(config.setup).toEqual({ start: 'npm start', readyUrl: 'http://127.0.0.1:3000', readyTimeoutSeconds: 120 });
    expect(config.network).toBe('none');
  });

  it('lets each dashboard field win and keeps the rest of the file', () => {
    const merged = parseFlowcheckConfig(applyFlowcheckOverrides(validEnabled, { start: 'npm run serve', network: 'open' }));
    expect(merged.setup).toEqual({ ...validEnabled.setup, start: 'npm run serve' });
    expect(merged.network).toBe('open');
    expect(merged.env).toEqual(validEnabled.env);
    expect(merged.maxFlows).toBe(5);
  });

  it('turns a file that is on into a run that is off', () => {
    expect(parseFlowcheckConfig(applyFlowcheckOverrides(validEnabled, { enabled: false })).enabled).toBe(false);
  });

  it('returns the file unchanged without overrides, so its own errors still show', () => {
    expect(applyFlowcheckOverrides(validEnabled, undefined)).toBe(validEnabled);
    expect(applyFlowcheckOverrides([1], { start: 'x' })).toEqual([1]);
  });
});
