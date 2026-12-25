import { collectDurableChanges } from "../durable-tools.ts";
import { sourceAllowed } from "../context.ts";
import { Repository } from "../git.ts";
import { ReviewPolicy } from "../policy.ts";
import { readFile } from "node:fs/promises";
import { assess, countSnapshotBatches, ORIGINAL_PERFORMANCE_SNAPSHOTS, type FixtureLabels, type ReplayRecord } from "./index.ts";
import { runFixtureReplay } from "./replay.ts";

const args = process.argv.slice(2);
const command = args[0];
if (command === "baseline") {
  const repo = args[1];
  if (!repo) throw new Error("Usage: node --experimental-strip-types src/review/evaluation/cli.ts baseline <local-repo>");
  for (const snapshot of ORIGINAL_PERFORMANCE_SNAPSHOTS) {
    const count = await countSnapshotBatches(repo, snapshot.base, snapshot.head);
    const repository = new Repository(repo);
    const { base, head } = snapshot;
    const [changes, baseTree, headTree] = await Promise.all([
      repository.changes(base, head), repository.tree(base), repository.tree(head),
    ]);
    const policy = new ReviewPolicy();
    await policy.load(repository, baseTree);
    const { changed } = await collectDurableChanges({
      repository, base, head, changes, baseTree, headTree,
      allowed: (path) => sourceAllowed(path) && policy.allowed(path),
    });
    const minDiffToolBytes = [...changed.values()].flat()
      .reduce((size, line) => size + Buffer.byteLength(JSON.stringify(line)), 0);
    console.log(JSON.stringify({ snapshot: snapshot.id, base, head, plannedRequests: count, minDiffToolBytes }));
  }
} else if (command === "compare") {
  const runPath = args[1];
  const labelsPath = args[2];
  if (!runPath || !labelsPath) throw new Error("Usage: node --experimental-strip-types src/review/evaluation/cli.ts compare <run.json> <labels.json>");
  const record = JSON.parse(await readFile(runPath, "utf8")) as ReplayRecord;
  const labels = JSON.parse(await readFile(labelsPath, "utf8")) as FixtureLabels;
  console.log(JSON.stringify(assess(record, labels), null, 2));
} else if (command === "fixtures") {
  const candidateRoot = args[1];
  console.log(JSON.stringify(await runFixtureReplay(candidateRoot), null, 2));
} else {
  throw new Error("Commands: baseline, compare, fixtures");
}
