import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ReviewEngineError } from "./types.ts";

const execute = promisify(execFile);
export const MAX_GIT_OUTPUT = 32 * 1024 * 1024;

export interface BlobEntry {
  path: string;
  oid: string;
  size: number;
}

export interface ChangedFile {
  path: string;
  basePath: string;
  status: string;
}

export interface Patch {
  file: ChangedFile;
  text: string;
  right: Map<number, string>;
  left: Map<number, string>;
}

export class Repository {
  readonly path: string;
  private readonly signal?: AbortSignal;

  constructor(path: string, signal?: AbortSignal) {
    this.path = path;
    this.signal = signal;
  }

  async read(args: string[], pathspecs: "literal" | "magic" = "literal"): Promise<string> {
    this.signal?.throwIfAborted();
    try {
      const flags = pathspecs === "literal" ? ["--literal-pathspecs"] : [];
      const result = await execute("git", ["--no-pager", ...flags, ...args], {
        cwd: this.path,
        maxBuffer: MAX_GIT_OUTPUT,
        signal: this.signal,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LANG: "C.UTF-8",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        },
      });
      return result.stdout;
    } catch {
      this.signal?.throwIfAborted();
      throw new ReviewEngineError("git");
    }
  }

  async resolve(ref: string): Promise<string> {
    return (await this.read(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
  }

  async tree(ref: string): Promise<Map<string, BlobEntry>> {
    const tree = await this.read(["ls-tree", "-rlz", "--full-tree", ref]);
    const rows = new Map<string, BlobEntry>();
    for (const row of tree.split("\0")) {
      const tab = row.indexOf("\t");
      if (tab < 0) continue;
      const [mode, type, oid, size] = row.slice(0, tab).trim().split(/ +/);
      const path = row.slice(tab + 1);
      if (type === "blob" && (mode === "100644" || mode === "100755")) {
        rows.set(path, { path, oid, size: Number(size) });
      }
    }
    return rows;
  }

  async blob(entry: BlobEntry): Promise<string | undefined> {
    const result = await this.read(["cat-file", "blob", entry.oid]);
    return result.includes("\0") || result.includes("\uFFFD") ? undefined : result;
  }

  async changes(base: string, head: string): Promise<ChangedFile[]> {
    // GitHub reviews are anchored to three-dot PR diffs. The caller supplies
    // the merge base, which also supports shallow or pre-fetched repositories.
    const output = await this.read(["diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", "--no-textconv", base, head, "--"]);
    const tokens = output.split("\0");
    const changes: ChangedFile[] = [];
    for (let index = 0; index < tokens.length - 1;) {
      const status = tokens[index++];
      const basePath = tokens[index++];
      const path = status.startsWith("R") || status.startsWith("C") ? tokens[index++] : basePath;
      changes.push({ status: status[0], basePath, path });
    }
    return changes;
  }

  async patch(base: string, head: string, file: ChangedFile): Promise<Patch> {
    const paths = Array.from(new Set([file.basePath, file.path]));
    const options = [
      "--no-color", "--no-ext-diff", "--no-textconv",
      "--no-indent-heuristic", "--diff-algorithm=myers", "--find-renames",
    ];
    const patchOf = (specs: string[], pathspecs?: "magic") => this.read(
      ["diff", "--patch", ...options, "--src-prefix=a/", "--dst-prefix=b/", "--unified=3", base, head, "--", ...specs],
      pathspecs,
    );
    let diff = await patchOf(paths);
    // A pathspec also matches everything under a directory of the same name, so a file replaced by a directory would
    // bring the directory's files (an unnamed `.env` among them) into its patch. Exclude them by their exact names.
    if (diff.indexOf("\ndiff --git ") !== -1) {
      const names = (await this.read(["diff", "--name-status", "-z", ...options, base, head, "--", ...paths]))
        .split("\0").filter((token) => token !== "" && !/^[ACDMRTUX]\d*$/.test(token));
      const extra = [...new Set(names)].filter((name) => !paths.includes(name));
      if (extra.length > 0) {
        diff = await patchOf([...paths.map((path) => `:(literal)${path}`), ...extra.map((path) => `:(exclude,literal)${path}`)], "magic");
      }
    }
    const right = new Map<number, string>();
    const left = new Map<number, string>();
    let oldLine: number | undefined;
    let newLine: number | undefined;
    for (const line of diff.split("\n")) {
      if (line.startsWith("diff --git ")) {
        oldLine = undefined;
        newLine = undefined;
      }
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        continue;
      }
      if (oldLine === undefined || newLine === undefined) continue;
      if (line.startsWith("+")) right.set(newLine++, line.slice(1));
      else if (line.startsWith("-")) left.set(oldLine++, line.slice(1));
      else if (line.startsWith(" ")) {
        oldLine++;
        newLine++;
      }
    }
    return { file, text: diff, right, left };
  }
}
