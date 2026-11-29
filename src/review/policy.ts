import { posix } from "node:path";
import ignore from "ignore";
import { z } from "zod";
import { sourceAllowed } from "./context.ts";
import type { BlobEntry, Repository } from "./git.ts";

const pathScopes = z.array(z.string().max(300)).max(64);
const settings = z.object({
  ignorePatterns: z.string().max(10_000).optional(),
  strictness: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  instructions: z.string().max(4000).optional(),
  disabledRules: z.array(z.string()).max(64).optional(),
  rules: z.array(z.object({
    id: z.string().optional(),
    rule: z.string().max(2000),
    scope: pathScopes.optional(),
    severity: z.enum(["low", "medium", "high"]).optional(),
    enabled: z.boolean().optional(),
  })).max(64).optional(),
});
const references = z.object({
  files: z.array(z.object({
    path: z.string().max(500),
    description: z.string().max(600).optional(),
    scope: pathScopes.optional(),
  })).max(64),
});

type Settings = z.infer<typeof settings>;
type ScopedConfig = {
  source: string;
  settings: Settings;
  matcher?: ReturnType<typeof ignore>;
};
type ScopedRule = { path: string; appliesTo: string[]; content: string };

async function readJSON<T>(repository: Repository, entry: BlobEntry, schema: z.ZodType<T>): Promise<T | undefined> {
  if (entry.size > 36 * 1024) return undefined;
  const text = await repository.blob(entry);
  if (!text) return undefined;
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function directories(path: string): string[] {
  const result = [posix.dirname(path)];
  while (result.at(-1) !== ".") result.push(posix.dirname(result.at(-1)!));
  return result.reverse();
}

function matches(path: string, scope: string[] | undefined): boolean {
  return !scope?.length || scope.some((pattern) => posix.matchesGlob(path, pattern));
}

export class ReviewPolicy {
  private readonly configs = new Map<string, ScopedConfig>();
  private readonly files = new Map<string, z.infer<typeof references>["files"]>();

  async load(repository: Repository, tree: Map<string, BlobEntry>): Promise<void> {
    const folderScopes = new Set<string>();
    for (const path of tree.keys()) {
      if (/(?:^|\/)\.greptile\/(?:config\.json|files\.json|rules\.md)$/.test(path)) {
        folderScopes.add(posix.dirname(posix.dirname(path)));
      }
    }
    for (const [path, entry] of tree) {
      if (/(?:^|\/)\.(?:open-)?greptile\/config\.json$/.test(path) || path === "greptile.json") {
        const scope = path === "greptile.json" ? "." : posix.dirname(posix.dirname(path));
        if (path === "greptile.json" && folderScopes.has(scope)) continue;
        if (this.configs.get(scope)?.source.endsWith(".open-greptile/config.json")) continue;
        const parsed = await readJSON(repository, entry, settings);
        if (parsed) {
          this.configs.set(scope, {
            source: path,
            settings: parsed,
            matcher: parsed.ignorePatterns === undefined ? undefined : ignore().add(parsed.ignorePatterns),
          });
        }
      } else if (/(?:^|\/)\.greptile\/files\.json$/.test(path)) {
        const parsed = await readJSON(repository, entry, references);
        if (parsed) this.files.set(posix.dirname(posix.dirname(path)), parsed.files);
      }
    }
  }

  allowed(path: string): boolean {
    for (const dir of directories(path).reverse()) {
      const matcher = this.configs.get(dir)?.matcher;
      if (matcher) return !matcher.ignores(posix.relative(dir, path));
    }
    return true;
  }

  minimumSeverity(path: string): number {
    for (const dir of directories(path).reverse()) {
      const strictness = this.configs.get(dir)?.settings.strictness;
      if (strictness) return strictness === 3 ? 4 : strictness;
    }
    return 2;
  }

  rules(paths: string[]): ScopedRule[] {
    const grouped = new Map<string, ScopedRule>();
    for (const path of paths) {
      const activeRules = new Map<string, { source: string; content: string }>();
      for (const dir of directories(path)) {
        const config = this.configs.get(dir);
        if (!config) continue;
        const relativePath = posix.relative(dir, path);
        if (config.settings.instructions) {
          activeRules.set(config.source + "/instructions", {
            source: config.source,
            content: config.settings.instructions,
          });
        }
        for (const disabled of config.settings.disabledRules ?? []) activeRules.delete("id:" + disabled);
        for (const [index, rule] of (config.settings.rules ?? []).entries()) {
          if (rule.enabled === false || !matches(relativePath, rule.scope)) continue;
          activeRules.set(rule.id ? "id:" + rule.id : config.source + "/rule/" + index, {
            source: config.source,
            content: rule.severity ? `[${rule.severity}] ${rule.rule}` : rule.rule,
          });
        }
      }
      for (const rule of activeRules.values()) {
        const key = JSON.stringify([rule.source, rule.content]);
        const group = grouped.get(key) ?? { path: rule.source, content: rule.content, appliesTo: [] };
        group.appliesTo.push(path);
        grouped.set(key, group);
      }
    }
    return [...grouped.values()].slice(0, 20);
  }

  async contextFiles(
    repository: Repository,
    tree: Map<string, BlobEntry>,
    paths: string[],
  ): Promise<Array<{ title: string; content: string }>> {
    const files = new Map<string, string>();
    for (const path of paths) {
      for (const dir of directories(path)) {
        const relative = posix.relative(dir, path);
        for (const file of this.files.get(dir) ?? []) {
          if (!matches(relative, file.scope) || posix.isAbsolute(file.path) || file.path.split("/").includes("..")) continue;
          const candidate = posix.join(dir, file.path);
          if (sourceAllowed(candidate) && this.allowed(candidate)) files.set(candidate, file.description ?? "");
        }
      }
    }
    const result = [];
    for (const [path, description] of files) {
      if (result.length >= 5) break;
      const entry = tree.get(path);
      if (!entry || entry.size > 16 * 1024) continue;
      const content = await repository.blob(entry);
      if (content?.trim()) result.push({ title: description ? path + " — " + description : path, content });
    }
    return result;
  }
}
