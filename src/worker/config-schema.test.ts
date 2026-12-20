// The MODEL_PROVIDER name is part of the documented environment schema. An
// unknown value used to crash the worker's import with a raw ZodError; it must
// now be a plain, readable configuration error that names the valid values.
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { checkConfiguration } from './doctor-checks.ts';
import { parseProviderName, providerFromEnv, providerNames } from './config-schema.ts';

function importWorker(env: Record<string, string | undefined>) {
  try {
    execFileSync(process.execPath, [
      '--experimental-strip-types', '--input-type=module', '-e', "await import('./src/worker/config.ts')",
    ], {
      cwd: new URL('../..', import.meta.url).pathname,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30_000,
    });
    return { ok: true, stderr: '' };
  } catch (error) {
    const failure = error as { stderr?: string; stdout?: string };
    return { ok: false, stderr: `${failure.stderr ?? ''}${failure.stdout ?? ''}` };
  }
}

describe('MODEL_PROVIDER', () => {
  it('accepts every documented provider and defaults to ollama', () => {
    for (const name of providerNames) expect(parseProviderName(name)).toBe(name);
    expect(parseProviderName(undefined)).toBe('ollama');
    expect(parseProviderName('  ')).toBe('ollama');
    expect(parseProviderName(' openai ')).toBe('openai');
  });

  it('names the valid values in a plain Error, not a ZodError', () => {
    expect(() => parseProviderName('gpt-4')).toThrowError(
      'MODEL_PROVIDER is "gpt-4", which is not a provider. Set it to one of: ollama, openai, anthropic, openai-compatible, opencode, codex-agent, claude-code.',
    );
    try {
      parseProviderName('gpt-4');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe('Error');
      expect((error as Error).message).not.toContain('ZodError');
      expect((error as Error).message).not.toContain('invalid_enum_value');
    }
  });

  it('stops the worker import with the readable message', () => {
    const failure = importWorker({ MODEL_PROVIDER: 'gpt-4' });
    expect(failure.ok).toBe(false);
    expect(failure.stderr).toContain('MODEL_PROVIDER is "gpt-4", which is not a provider.');
    expect(failure.stderr).toContain('ollama, openai, anthropic, openai-compatible, opencode, codex-agent, claude-code');
    expect(failure.stderr).not.toContain('ZodError');
  });

  it('is reported by the doctor as a config failure with the values to use', () => {
    const result = checkConfiguration({ MODEL_PROVIDER: 'gpt-4' });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('Set it to one of: ollama, openai, anthropic, openai-compatible, opencode, codex-agent, claude-code.');
  });

  it('maps each provider to the same runtime shape the worker uses', () => {
    expect(providerFromEnv('claude-code', { CLAUDE_REVIEW_MODEL: 'sonnet' })).toEqual({ kind: 'claude-code', model: 'sonnet' });
    expect(providerFromEnv('codex-agent', {})).toEqual({ kind: 'codex-agent', model: undefined });
  });
});
