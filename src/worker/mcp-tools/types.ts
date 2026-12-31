import { z } from 'zod';
import type { V1Repository } from '../api-v1/routes.ts';
import type { Job } from '../types.ts';

/** What the MCP tools read. The stdio and HTTP servers pass their own sources; tests pass fakes. */
export interface McpDeps {
  repositories: () => Promise<V1Repository[]>;
  jobs: () => Promise<Job[]>;
}

import type { ApiPermission } from '../api-v1/keys.ts';

export interface McpTool {
  name: string;
  description: string;
  input: z.ZodRawShape;
  /** Refuses an argument the tool does not declare instead of dropping it. */
  strictInput?: boolean;
  readOnly: boolean;
  /** The API-key permission a writing tool needs over HTTP. A writing tool that names none needs an Admin key. */
  permission?: ApiPermission;
  /** Receives arguments already validated against `input`. Throw McpToolError for an expected failure. */
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

/** The schema a tool's arguments are advertised with and validated against. */
export const inputSchemaOf = (tool: McpTool) => (tool.strictInput ? z.strictObject(tool.input) : z.object(tool.input));

/** An expected failure, reported to the client as a tool result with isError and this code. */
export class McpToolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'McpToolError';
    this.code = code;
  }
}
