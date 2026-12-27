/** What a CLI command module may touch, so tests can drive it without a real terminal, home directory or network. */
export interface CliContext {
  env: NodeJS.ProcessEnv;
  /** Directory holding the CLI's saved settings and credentials. */
  configDir: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetch: typeof fetch;
  isTTY: boolean;
}

/** A command module's entry point: arguments after the command name in, process exit code out. */
export type CliCommand = (argv: string[], context: CliContext) => Promise<number>;
