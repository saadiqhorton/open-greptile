import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ChangedLines } from "./types.ts";

const execute = promisify(execFile);
const COMMIT_ID = /^[0-9a-f]{40}$/;
const MAX_GIT_OUTPUT = 32 * 1024 * 1024;
const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const C_ESCAPES: Partial<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  '"': '"',
  "\\": "\\",
};

/**
 * Lines the head commit added or changed, relative to the base commit.
 * Right side only (1-based). Files with no added lines are omitted.
 */
export async function diffChangedLines(
  repositoryPath: string,
  baseSha: string,
  headSha: string,
  signal?: AbortSignal,
): Promise<ChangedLines[]> {
  if (!COMMIT_ID.test(baseSha) || !COMMIT_ID.test(headSha)) {
    throw new Error("invalid commit id");
  }
  signal?.throwIfAborted();
  let output: string;
  try {
    const result = await execute(
      "git",
      ["-C", repositoryPath, "--no-pager", "diff", "--unified=0", "--no-color", "--no-ext-diff", baseSha, headSha],
      {
        maxBuffer: MAX_GIT_OUTPUT,
        signal,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LANG: "C.UTF-8",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_OPTIONAL_LOCKS: "0",
        },
      },
    );
    output = result.stdout;
  } catch {
    signal?.throwIfAborted();
    throw new Error("diff failed");
  }
  return parseChangedLines(output);
}

function parseChangedLines(diff: string): ChangedLines[] {
  const byPath = new Map<string, Set<number>>();
  let current: Set<number> | undefined;
  // Remaining old and new lines in the current hunk. Hunk bodies are skipped
  // by count so that an added line such as "++ b/x" is not read as a header.
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+")) newLeft--;
      else if (line.startsWith("-")) oldLeft--;
      else if (line.startsWith(" ")) {
        oldLeft--;
        newLeft--;
      }
      continue;
    }

    if (line.startsWith("diff --git ")) {
      current = undefined;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = parseNewPath(line.slice(4));
      if (path === undefined) {
        current = undefined;
      } else {
        current = byPath.get(path) ?? new Set<number>();
        byPath.set(path, current);
      }
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      const start = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
      if (current && newLeft > 0) {
        for (let number = start; number < start + newLeft; number++) current.add(number);
      }
    }
  }

  return Array.from(byPath, ([path, lines]) => ({ path, lines: Array.from(lines).sort((a, b) => a - b) }))
    .filter((entry) => entry.lines.length > 0)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Returns the repo-relative new path, or undefined for "+++ /dev/null" (a deleted file). */
function parseNewPath(raw: string): string | undefined {
  const trimmed = raw.replace(/\t$/, "");
  if (trimmed === "/dev/null") return undefined;
  const name = trimmed.startsWith('"') ? unquoteGitPath(trimmed) : trimmed;
  return name.startsWith("b/") ? name.slice(2) : name;
}

/** Decodes a C-style quoted path as git writes it when it has special characters. */
function unquoteGitPath(quoted: string): string {
  if (quoted.length < 2 || !quoted.endsWith('"')) throw new Error("diff failed");
  const body = quoted.slice(1, -1);
  const parts: Buffer[] = [];
  let text = "";
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (char !== "\\") {
      text += char;
      continue;
    }
    const next = body[index + 1];
    if (next !== undefined && /[0-7]/.test(next)) {
      // Octal escapes are raw bytes (git writes UTF-8 names this way).
      const digits = /^[0-7]{1,3}/.exec(body.slice(index + 1))?.[0] ?? "";
      parts.push(Buffer.from(text, "utf8"), Buffer.from([Number.parseInt(digits, 8)]));
      text = "";
      index += digits.length;
      continue;
    }
    const mapped = next === undefined ? undefined : C_ESCAPES[next];
    if (mapped === undefined) throw new Error("diff failed");
    text += mapped;
    index++;
  }
  parts.push(Buffer.from(text, "utf8"));
  return Buffer.concat(parts).toString("utf8");
}
