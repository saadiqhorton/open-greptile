// pi-extension.ts - Pi coding agent extension adapter for agent-verification.
//
// Install: copy this file to .pi/extensions/agent-verification.ts in the project
// (or ~/.pi/agent/extensions/ for every project), with the skill's scripts in
// tools/agent-verification/scripts/. Set AGENT_VERIFICATION_SCRIPTS to point
// somewhere else.
//
// - "tool_call" runs before a tool executes and can block it with
//   { block: true, reason }. Pi's edit and write tools take { path }. The
//   extension passes the path to ../protect-tests.sh and blocks when it is
//   protected. It fails closed: an edit or write whose input has no path, or a
//   guard script that cannot run, is blocked.
// - "agent_before_settle" is Pi's last point before the agent goes idle, and it
//   can ask for one more turn. The extension runs ../run-gate.sh; on failure (or
//   no gate configured) it adds the output as a message and returns
//   { continue: true } once. A second failure in a row is not sent again.
//
// Tested with Pi 1.10.0 (@earendil-works/pi-coding-agent). No imports from Pi are
// needed, so the file loads without type packages.
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))

function scriptsDir(root: string): string | null {
  const candidates = [
    process.env.AGENT_VERIFICATION_SCRIPTS,
    path.join(root, "tools", "agent-verification", "scripts"),
    path.join(HERE, ".."),
  ].filter((d): d is string => Boolean(d))
  // An explicit AGENT_VERIFICATION_SCRIPTS is the only place checked.
  if (process.env.AGENT_VERIFICATION_SCRIPTS) candidates.splice(1)
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "protect-tests.sh")) && existsSync(path.join(dir, "run-gate.sh"))) return dir
  }
  return null
}

function runScript(root: string, script: string, args: string[]) {
  const dir = scriptsDir(root)
  if (!dir) return { code: -1, stderr: "agent-verification scripts not found (looked in tools/agent-verification/scripts)" }
  const r = spawnSync("bash", [path.join(dir, script), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GATE_ROOT: root },
    timeout: 600000,
  })
  if (r.error) return { code: -1, stderr: String(r.error.message || r.error) }
  return { code: r.status === null ? -1 : r.status, stderr: (r.stderr || "").trim(), stdout: (r.stdout || "").trim() }
}

function repoRoot(cwd: string): string {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" })
  const top = (r.stdout || "").trim()
  return r.status === 0 && top ? top : cwd
}

type PiApi = {
  on(event: string, handler: (event: any, ctx: any) => unknown): void
}

export default function agentVerification(pi: PiApi) {
  let sentBack = false

  pi.on("tool_call", async (event, ctx) => {
    const tool = event && event.toolName
    if (tool !== "edit" && tool !== "write") return
    if (process.env.ALLOW_PROTECTED_TEST_EDITS === "1") return
    const input = event.input
    if (!input || typeof input !== "object" || typeof input.path !== "string" || !input.path) {
      return { block: true, reason: `Blocked: ${tool} input has no path` }
    }
    const cwd = (ctx && ctx.cwd) || process.cwd()
    const target = path.isAbsolute(input.path) ? input.path : path.resolve(cwd, input.path)
    // From the repository root, like the gate below: from a subfolder the scripts are not found
    // (every edit would be blocked) and protect-tests.sh would get the wrong GATE_ROOT.
    const r = runScript(repoRoot(cwd), "protect-tests.sh", ["--", target])
    if (r.code === 0) return
    if (r.code === 2) return { block: true, reason: r.stderr || "Blocked: protected path" }
    return { block: true, reason: `Blocked: protect-tests.sh could not check this edit (${r.stderr || "exit " + r.code})` }
  })

  pi.on("agent_before_settle", async (event, ctx) => {
    const cwd = (ctx && ctx.cwd) || process.cwd()
    const r = runScript(repoRoot(cwd), "run-gate.sh", [])
    if (r.code === 0) {
      sentBack = false
      return
    }
    if (sentBack) return
    sentBack = true
    const failure = r.stderr || r.stdout || `Gate failed (exit ${r.code})`
    const entries = Array.isArray(event && event.entries) ? event.entries : []
    return {
      entries: [
        ...entries,
        {
          type: "custom_message",
          customType: "agent-verification-gate",
          content: `The verification gate failed. Fix the problem, then finish.\n\n${failure}`,
          display: true,
        },
      ],
      continue: true,
    }
  })
}
