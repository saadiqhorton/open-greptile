/** What a CLI command module may touch, so tests can drive it without a real terminal, home directory or network. */
export interface CliContext {
  env: NodeJS.ProcessEnv;
  /** Directory holding the CLI's saved settings and credentials. */
  configDir: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetch: typeof fetch;
  isTTY: boolean;
  /** Terminal width in columns when stdout is a terminal; listings cut rows to it (CLI-107). */
  columns?: number | undefined;
  /** Whether stdin is a terminal; `isTTY` describes stdout. A prompt needs both. */
  stdinIsTTY?: boolean;
  /** Reads all of stdin; `login --api-key` uses it when no key value is given. Absent in tests that never pipe input. */
  readStdin?: () => Promise<string>;
  /** Asks one question at a terminal and returns the answer line (CLI-84). Absent when no terminal is attached. */
  ask?: (question: string) => Promise<string>;
}

/** A command module's entry point: arguments after the command name in, process exit code out. */
export type CliCommand = (argv: string[], context: CliContext) => Promise<number>;
