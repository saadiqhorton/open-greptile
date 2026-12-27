import { z } from 'zod';
import { ApiProblem } from '../api-v1/problem.ts';
import {
  applyReviewSettingsPatch,
  readReviewSettings,
  resolveReviewTarget,
  reviewSettingsView,
  type ReviewSettingsTarget,
} from '../api-v1/review-settings.ts';
import { McpToolError, type McpDeps, type McpTool } from './types.ts';

/** Defines a tool whose handler receives arguments already parsed by its input shape. */
function defineTool<S extends z.ZodRawShape>(spec: {
  name: string;
  description: string;
  input: S;
  readOnly: boolean;
  run: (args: z.infer<z.ZodObject<S>>) => unknown;
}): McpTool {
  return {
    name: spec.name,
    description: spec.description,
    input: spec.input,
    readOnly: spec.readOnly,
    handler: async (args) => {
      try {
        return await spec.run(args as z.infer<z.ZodObject<S>>);
      } catch (error) {
        if (error instanceof ApiProblem) throw new McpToolError(error.type, error.detail ?? error.title);
        throw error;
      }
    },
  };
}

const repositoryIdInput = z.string().min(1).max(2048).optional();

/** The review-settings tools (MCP-58 and MCP-59). Settings live in the worker store, never in repository config files. */
export function settingsTools(deps: McpDeps): McpTool[] {
  return [
    defineTool({
      name: 'get_review_settings',
      description: 'Read effective review settings. Without repositoryId, returns the organization settings; with repositoryId, returns that repository with its organization defaults applied. Repository config files and custom rules are not included.',
      input: { repositoryId: repositoryIdInput },
      readOnly: true,
      run: async (args) => {
        const target: ReviewSettingsTarget = await resolveReviewTarget(deps.repositories, args.repositoryId);
        return reviewSettingsView(target, readReviewSettings(target).effective);
      },
    }),
    defineTool({
      name: 'update_review_settings',
      description: 'Update organization review settings with JSON merge-patch semantics. Omitted fields stay unchanged; null clears a field back to its default. Repository-level updates are not supported.',
      input: {
        repositoryId: repositoryIdInput,
        patch: z.record(z.string(), z.unknown()),
      },
      readOnly: false,
      run: async (args) => {
        if (args.repositoryId !== undefined) {
          throw new McpToolError('bad_request', 'Repository-level review settings cannot be updated here: repositories have no enabled setting to change.');
        }
        if (Object.keys(args.patch).length === 0) {
          throw new McpToolError('bad_request', 'An update must set at least one field.');
        }
        const target: ReviewSettingsTarget = { kind: 'ORGANIZATION' };
        applyReviewSettingsPatch(target, args.patch);
        return reviewSettingsView(target, readReviewSettings(target).effective);
      },
    }),
  ];
}
