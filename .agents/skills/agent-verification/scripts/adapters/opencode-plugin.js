// opencode-plugin.js - OpenCode plugin adapter for agent-verification.
// Works with OpenCode V1 (1.18.29+, tested on 1.19.6) and OpenCode V2 (tested on 2.6.6).
//
// Install: copy this file into the project's .opencode/plugins/ folder, with the
// skill's scripts in tools/agent-verification/scripts/. Set
// AGENT_VERIFICATION_SCRIPTS to point somewhere else.
//
// The default export is the object form that supports both versions
// (https://opencode.ai/docs/build/plugins/migrate-v1/ , "Support V1 and V2 from one package"):
// - V1 calls server(), which returns the "tool.execute.before" and "event" hooks
//   (https://opencode.ai/v1/docs/plugins/).
// - V2 calls setup(ctx), which registers ctx.tool.hook("execute.before") and
//   subscribes to ctx.event (https://opencode.ai/docs/build/plugins/server/).
//
// Edit guard: before edit, write, apply_patch (V1) or patch (V2), the file path
// (V1: filePath, V2: path) or the patch text goes to protect-tests.sh. A
// protected path blocks the call by throwing, as the docs' .env protection
// example does. Fails closed: an edit tool whose input has no path, or guard
// scripts that cannot run, block the call.
//
// Gate: on session.idle the gate runs. On failure (or no gate configured) the
// output is sent back to the session once, so the agent keeps working. A second
// failure in a row is not sent again, so it cannot loop.
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PATH_TOOLS = new Set(["edit", "write"])
const PATCH_TOOLS = new Set(["apply_patch", "patch"])

function scriptsDir(root) {
  const candidates = [
    process.env.AGENT_VERIFICATION_SCRIPTS,
    path.join(root, "tools", "agent-verification", "scripts"),
    path.join(HERE, ".."),
  ].filter(Boolean)
  // An explicit AGENT_VERIFICATION_SCRIPTS is the only place checked.
  if (process.env.AGENT_VERIFICATION_SCRIPTS) candidates.splice(1)
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "protect-tests.sh")) && existsSync(path.join(dir, "run-gate.sh"))) return dir
  }
  return null
}

function runScript(root, script, args, input) {
  const dir = scriptsDir(root)
  if (!dir) return { code: -1, stderr: "agent-verification scripts not found (looked in tools/agent-verification/scripts)" }
  const r = spawnSync("bash", [path.join(dir, script), ...args], {
    cwd: root,
    input: input ?? "",
    encoding: "utf8",
    env: { ...process.env, GATE_ROOT: root },
    timeout: 600000,
  })
  if (r.error) return { code: -1, stderr: String(r.error.message || r.error) }
  return { code: r.status === null ? -1 : r.status, stderr: (r.stderr || "").trim(), stdout: (r.stdout || "").trim() }
}

// Returns a block reason, or null to allow.
function checkToolCall(root, tool, args) {
  if (!PATH_TOOLS.has(tool) && !PATCH_TOOLS.has(tool)) return null
  if (process.env.ALLOW_PROTECTED_TEST_EDITS === "1") return null
  if (!args || typeof args !== "object") return `Blocked: can't read the ${tool} tool input`
  let r
  if (PATCH_TOOLS.has(tool)) {
    if (typeof args.patchText !== "string" || !args.patchText.trim()) return `Blocked: ${tool} input has no patchText`
    r = runScript(root, "protect-tests.sh", ["--patch", "-"], args.patchText)
  } else {
    const file = typeof args.filePath === "string" && args.filePath ? args.filePath : args.path
    if (typeof file !== "string" || !file) return `Blocked: ${tool} input has no file path`
    r = runScript(root, "protect-tests.sh", ["--", file])
  }
  if (r.code === 0) return null
  if (r.code === 2) return r.stderr || "Blocked: protected path"
  return `Blocked: protect-tests.sh could not check this edit (${r.stderr || "exit " + r.code})`
}

// Returns the gate failure text, or null when the gate passes.
function runGate(root) {
  const r = runScript(root, "run-gate.sh", [])
  if (r.code === 0) return null
  return r.stderr || r.stdout || `Gate failed (exit ${r.code})`
}

function gateMessage(failure) {
  return `The verification gate failed. Fix the problem, then finish.\n\n${failure}`
}

// One "sent back" flag per session, shared by both versions.
const sentBack = new Set()

// Returns the message to send back, or null.
function gateFollowUp(root, sessionID) {
  const failure = runGate(root)
  if (failure === null) {
    sentBack.delete(sessionID)
    return null
  }
  if (sentBack.has(sessionID)) return null
  sentBack.add(sessionID)
  return gateMessage(failure)
}

// OpenCode V1
async function server({ client, directory }) {
  const root = directory || process.cwd()
  return {
    "tool.execute.before": async (input, output) => {
      const reason = checkToolCall(root, input && input.tool, output && output.args)
      if (reason) throw new Error(reason)
    },
    event: async ({ event }) => {
      if (!event || event.type !== "session.idle") return
      const id = event.properties && event.properties.sessionID
      if (!id) return
      const text = gateFollowUp(root, id)
      if (text === null) return
      await client.session.promptAsync({
        path: { id },
        body: { parts: [{ type: "text", text }] },
      })
    },
  }
}

// OpenCode V2
async function setup(ctx) {
  const root = (ctx.location && ctx.location.directory) || process.cwd()
  await ctx.tool.hook("execute.before", (event) => {
    const reason = checkToolCall(root, event && event.tool, event && event.input)
    if (reason) throw new Error(reason)
  })
  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        // V2 marks the end of a run with session.execution.succeeded; session.idle is
        // still listed in the V2 API but was not delivered in a live 2.6.6 run.
        if (!event || !["session.idle", "session.execution.succeeded"].includes(event.type)) continue
        const id = event.data && event.data.sessionID
        if (!id) continue
        const text = gateFollowUp(root, id)
        if (text === null) continue
        await ctx.session.prompt({ sessionID: id, text })
      }
    } catch {
      // The subscription ends when the plugin unloads.
    }
  })()
  return () => controller.abort()
}

export default {
  id: "agent-verification",
  setup,
  server,
}
