import { readFileSync } from 'node:fs';
import type { CliCommand } from './context.ts';

/** The package version from the root package.json, read at call time so it tracks the installed package. */
export function packageVersion(): string {
  const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };
  return manifest.version;
}

export const versionCommand: CliCommand = async (_argv, context) => {
  context.stdout(`opengreptile ${packageVersion()}\n`);
  return 0;
};
