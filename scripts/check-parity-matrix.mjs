// Checks .agentic/spec/parity-matrix.md. Exits 0 only when every row is finished:
// `pass` with real files and tests, or `excluded` with a reason.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const matrixPath = resolve(root, process.argv[2] ?? ".agentic/spec/parity-matrix.md");
const COLUMNS = ["ID", "Feature", "Configurable", "Source", "Observed", "Status", "Files", "Tests", "Control", "Notes"];
const STATUSES = new Set(["pass", "excluded", "todo", "blocked"]);
const TEST_FILE = /\.(test|browser)\.(ts|tsx|mjs)$/;

const cellsOf = (line) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
const listOf = (cell) => cell.split(";").map((item) => item.trim().replace(/^`|`$/g, "")).filter(Boolean);
const isBlank = (cell) => cell === "" || cell === "-" || cell === "—";

const cache = new Map();
function textOf(path) {
  if (!cache.has(path)) {
    const full = resolve(root, path);
    cache.set(path, existsSync(full) ? readFileSync(full, "utf8").replaceAll("\\", "") : null);
  }
  return cache.get(path);
}

function rowErrors(row) {
  const errors = [];
  for (const column of ["Feature", "Observed"]) if (isBlank(row[column])) errors.push(`${column} is empty`);
  if (!row.Source.includes("https://www.greptile.com/")) errors.push("Source has no greptile.com URL");
  if (!["yes", "no"].includes(row.Configurable)) errors.push(`Configurable must be yes or no, not "${row.Configurable}"`);
  if (!STATUSES.has(row.Status)) errors.push(`unknown status "${row.Status}"`);
  if (row.Status === "todo" || row.Status === "blocked") errors.push(`not finished (${row.Status})`);
  if (row.Status === "excluded" && isBlank(row.Notes)) errors.push("excluded without a reason in Notes");
  if (row.Status !== "pass") return errors;

  const files = isBlank(row.Files) ? [] : listOf(row.Files);
  if (files.length === 0) errors.push("pass without an implementing file");
  for (const file of files) if (!existsSync(resolve(root, file))) errors.push(`missing file ${file}`);

  const tests = isBlank(row.Tests) ? [] : listOf(row.Tests);
  if (tests.length === 0) errors.push("pass without a named test");
  for (const test of tests) {
    const split = test.indexOf("::");
    if (split < 0) { errors.push(`test must be path::title: ${test}`); continue; }
    const file = test.slice(0, split);
    const title = test.slice(split + 2);
    if (!TEST_FILE.test(file)) errors.push(`not a test file: ${file}`);
    else if (textOf(file) === null) errors.push(`missing test file ${file}`);
    else if (title === "" || !textOf(file).includes(title)) errors.push(`no test titled "${title}" in ${file}`);
  }

  const notApplicable = /^n\/a\b/i.test(row.Control);
  if (row.Configurable === "yes" && (isBlank(row.Control) || notApplicable)) errors.push("configurable pass row without a dashboard control");
  if (row.Configurable === "no" && !/^n\/a\b.*\w{3,}/i.test(row.Control)) errors.push("Control must be `n/a` with a reason");
  return errors;
}

if (!existsSync(matrixPath)) {
  console.error(`No parity matrix at ${matrixPath}`);
  process.exit(1);
}

const problems = [];
const counts = {};
const seen = new Set();
let inTable = false;
for (const [index, line] of readFileSync(matrixPath, "utf8").split("\n").entries()) {
  if (!line.trim().startsWith("|")) { inTable = false; continue; }
  const cells = cellsOf(line);
  if (cells[0] === "ID") {
    inTable = cells.join() === COLUMNS.join();
    if (!inTable) problems.push(`line ${index + 1}: header must be ${COLUMNS.join(" | ")}`);
    continue;
  }
  if (!inTable || cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
  if (cells.length !== COLUMNS.length) { problems.push(`line ${index + 1}: ${cells.length} cells, expected ${COLUMNS.length}`); continue; }
  const row = Object.fromEntries(COLUMNS.map((column, at) => [column, cells[at]]));
  if (!/^[A-Z]+-\d+$/.test(row.ID)) problems.push(`line ${index + 1}: bad ID "${row.ID}"`);
  if (seen.has(row.ID)) problems.push(`${row.ID}: duplicate ID`);
  seen.add(row.ID);
  counts[row.Status] = (counts[row.Status] ?? 0) + 1;
  for (const error of rowErrors(row)) problems.push(`${row.ID}: ${error}`);
}

if (seen.size === 0) problems.push("the matrix has no rows");
console.log(`${seen.size} rows: ${Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(", ") || "none"}`);
for (const problem of problems) console.error(problem);
process.exitCode = problems.length === 0 ? 0 : 1;
