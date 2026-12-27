import { expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { rulesCommand } from './rules.ts';

function context(overrides: Partial<CliContext>): { context: CliContext; calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    context: {
      env: {}, configDir: '/unused', stdout: () => {}, stderr: () => {}, isTTY: true,
      fetch: (async () => { calls.push(1); return new Response(null, { status: 204 }); }) as typeof fetch,
      ...overrides,
    },
  };
}

it.each([
  ['CLI-123 refuses to delete on piped stdin even with a terminal stdout', ['delete', 'rule-1'], { stdinIsTTY: false }],
  ['CLI-123 refuses to delete with --no-input and no --force', ['delete', 'rule-1', '--no-input'], { stdinIsTTY: true }],
] as const)('%s', async (_title, argv, overrides) => {
  const run = context(overrides);
  expect(await rulesCommand([...argv], run.context)).toBe(2);
  expect(run.calls).toEqual([]);
});
