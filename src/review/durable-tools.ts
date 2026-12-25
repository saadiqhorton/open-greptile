import { z } from "zod";
import { questionTerms, SourceIndex, sourceAllowed, type ContextSnippet } from "./context.ts";
import { Repository, type BlobEntry, type ChangedFile, type Patch } from "./git.ts";

const maxOutput = 8_000;
const maxBlobBytes = 128 * 1024;
const pathParam = z.string().min(1).max(4096);
const offsetParam = z.number().int().nonnegative();

export type DiffLine = {
  path: string;
  line: number;
  side: "RIGHT" | "LEFT";
  code: string;
};

export type InventoryEntry =
  | { path: string; kind: "changed"; status: string; lines: number }
  | { path: string; kind: "excluded" | "unresolved"; reason: string };

const diffEvidence = z.object({ kind: z.literal("diff"), path: z.string(), start: offsetParam, end: offsetParam });
const sourceEvidence = z.object({
  kind: z.literal("source"),
  snippets: z.array(z.object({ path: z.string(), start: z.number().int().positive(), content: z.string() })),
});

export function changedDiffLines(patch: Patch): DiffLine[] {
  const right = [...patch.right].map(([line, code]): DiffLine =>
    ({ path: patch.file.path, line, side: "RIGHT", code }));
  const left = [...patch.left].map(([line, code]): DiffLine =>
    ({ path: patch.file.basePath, line, side: "LEFT", code }));
  return [...right, ...left].sort((a, b) => a.line - b.line || a.side.localeCompare(b.side));
}

export async function collectDurableChanges(input: {
  repository: Repository;
  base: string;
  head: string;
  changes: ChangedFile[];
  baseTree: Map<string, BlobEntry>;
  headTree: Map<string, BlobEntry>;
  allowed: (path: string) => boolean;
}) {
  const { repository, base, head, changes, baseTree, headTree, allowed } = input;
  const inventory: InventoryEntry[] = [];
  const patches: Patch[] = [];
  const changed = new Map<string, DiffLine[]>();
  const blocked = new Set<string>();
  for (const file of changes) {
    const { path, basePath, status } = file;
    if (!allowed(path) || !allowed(basePath)) {
      blocked.add(path);
      blocked.add(basePath);
      if (sourceAllowed(path) && sourceAllowed(basePath)) inventory.push({ path, kind: "excluded", reason: "repository policy" });
      else inventory.push({ path, kind: "unresolved", reason: "source path restrictions" });
      continue;
    }
    if (status === "T" || (!baseTree.has(basePath) && !headTree.has(path))) {
      inventory.push({ path, kind: "unresolved", reason: "non-regular Git entry" });
      blocked.add(path);
      blocked.add(basePath);
      continue;
    }
    const patch = await repository.patch(base, head, file);
    const lines = changedDiffLines(patch);
    if (!lines.length || /[\0\uFFFD]/.test(patch.text)) {
      inventory.push({ path, kind: "unresolved", reason: "non-text or metadata-only change" });
      continue;
    }
    patches.push(patch);
    changed.set(path, lines);
    inventory.push({ path, kind: "changed", status, lines: lines.length });
  }

  return { inventory, patches, changed, blocked };
}

function tool<Input, Output>(
  name: string, description: string, schema: z.ZodType<Input>, run: (input: Input, signal?: AbortSignal) => Output | Promise<Output>,
) {
  const { $schema: _, ...parameters } = z.toJSONSchema(schema, { target: "draft-7" });
  return {
    name, description, parameters,
    async execute(input: unknown, signal?: AbortSignal): Promise<unknown> {
      signal?.throwIfAborted();
      const parsed = schema.safeParse(input);
      return parsed.success ? run(parsed.data, signal) : { error: "Invalid tool arguments" };
    },
  };
}

export function inventoryPage(inventory: InventoryEntry[], offset: number) {
  const files: InventoryEntry[] = [];
  let bytes = 0;
  for (let i = offset; i < inventory.length && files.length < 40; i++) {
    const file = inventory[i];
    bytes += Buffer.byteLength(JSON.stringify(file)) + 1;
    if (bytes > maxOutput && files.length) break;
    files.push(file);
  }
  const end = offset + files.length;
  return { files, nextOffset: end < inventory.length ? end : null };
}

export function snapshotReviewTools(options: {
  inventory: InventoryEntry[];
  changed: Map<string, DiffLine[]>;
  tree: Map<string, BlobEntry>;
  repositoryPath: string;
}) {
  const { inventory, changed, tree, repositoryPath } = options;
  let indexReady: Promise<SourceIndex> | undefined;
  let index: SourceIndex | undefined;
  const tools = [
    tool("list_changes", "List another page of the change inventory.", z.strictObject({ offset: offsetParam }),
      ({ offset }) => inventoryPage(inventory, offset)),
    tool("read_diff", "Read exact changed lines for a path. Start at offset 0 and follow nextOffset to the end.",
      z.strictObject({ path: pathParam, offset: offsetParam }), ({ path, offset }) => {
        const lines = changed.get(path);
        if (!lines || offset >= lines.length) return { error: "No changed source at that path and offset" };
        const page: DiffLine[] = [];
        let bytes = 0;
        let end = offset;
        while (end < lines.length) {
          const line = lines[end];
          const cost = Buffer.byteLength(JSON.stringify(line)) + 1;
          if (cost > maxOutput) {
            if (!page.length) return { error: "Changed line exceeds the tool limit" };
            break;
          }
          if (bytes + cost > maxOutput) break;
          bytes += cost;
          page.push(line);
          end++;
        }
        return { kind: "diff", path, start: offset, end, lines: page, nextOffset: end < lines.length ? end : null };
      }),
    tool("read_source", "Read a bounded line range from a tracked file at the review head.",
      z.strictObject({ path: pathParam, start: z.number().int().positive(), count: z.number().int().min(1).max(80) }),
      async ({ path, start, count }, signal) => {
        const entry = tree.get(path);
        if (!entry || entry.size > maxBlobBytes) return { error: "Source is unavailable for this path" };
        const content = await new Repository(repositoryPath, signal).blob(entry);
        if (content === undefined) return { error: "Source is unavailable for this path" };
        const lines = content.split("\n").slice(start - 1, start - 1 + count);
        const page: string[] = [];
        let bytes = 0;
        for (const line of lines) {
          bytes += Buffer.byteLength(JSON.stringify(line)) + 1;
          if (bytes > maxOutput) break;
          page.push(line);
        }
        if (!page.length) return { error: "No source within that range and tool limit" };
        return { kind: "source", snippets: [{ path, start, content: page.join("\n") }] };
      }),
    tool("search_source", "Search tracked head source for related identifiers and terms.",
      z.strictObject({ query: z.string().min(1).max(300) }), async ({ query }, signal) => {
        const terms = questionTerms(query);
        if (!terms.length) return { kind: "source", snippets: [] };
        indexReady ??= (async () => {
          index = new SourceIndex();
          await index.update(new Repository(repositoryPath, signal), tree);
          return index;
        })();
        const snippets: ContextSnippet[] = [];
        let bytes = 0;
        for (const snippet of (await indexReady).search(terms, "", 5)) {
          const next = Buffer.byteLength(JSON.stringify(snippet)) + 1;
          if (bytes + next > maxOutput) continue;
          bytes += next;
          snippets.push(snippet);
        }
        return { kind: "source", snippets };
      }),
  ];
  return {
    tools,
    async close() {
      await indexReady?.catch(() => undefined);
      index?.close();
    },
  };
}

export function evidenceFromTools(outputs: unknown[], changed: Map<string, DiffLine[]>) {
  const ranges = new Map<string, Array<{ start: number; end: number }>>();
  const snippets: ContextSnippet[] = [];
  for (const output of outputs) {
    const diff = diffEvidence.safeParse(output);
    if (diff.success) {
      const { path, start, end } = diff.data;
      const read = ranges.get(path) ?? [];
      read.push({ start, end });
      ranges.set(path, read);
    } else {
      const source = sourceEvidence.safeParse(output);
      if (source.success) snippets.push(...source.data.snippets);
    }
  }
  const complete = new Set<string>();
  const shown = new Map<string, DiffLine[]>();
  for (const [path, lines] of changed) {
    const offsets = new Set<number>();
    for (const { start, end } of ranges.get(path) ?? []) {
      if (end > lines.length) continue;
      for (let offset = start; offset < end; offset++) offsets.add(offset);
    }
    shown.set(path, [...offsets].map((offset) => lines[offset]));
    if (offsets.size === lines.length) complete.add(path);
  }
  return { complete, shown, snippets };
}
