// adapters-plugin.mjs - sample-input tests for the OpenCode plugin and Pi extension adapters.
// Usage: node adapters-plugin.mjs   (run from scripts/tests/run.sh, inside a test repo)
// Calls the adapters' hooks directly with the input shapes OpenCode 1.19.6 and Pi 1.10.0 send.
import path from "node:path"
import { pathToFileURL } from "node:url"

const A = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "adapters")
const ocPlugin = (await import(pathToFileURL(path.join(A, "opencode-plugin.js")).href)).default
let pass = 0, fail = 0
const ok = (n) => { pass++; console.log(`ok   - ${n}`) }
const bad = (n, d) => { fail++; console.log(`FAIL - ${n}`); if (d) console.log(`       ${d}`) }

async function blocked(fn) {
  try { await fn(); return null } catch (e) { return String(e && e.message || e) }
}

// ---------- OpenCode ----------
{
  const mod = await import(pathToFileURL(path.join(A, "opencode-plugin.js")).href)
  const exportNames = Object.keys(mod)
  const plugin = mod.default
  if (exportNames.length === 1 && exportNames[0] === "default" && plugin && typeof plugin === "object"
      && typeof plugin.id === "string" && typeof plugin.setup === "function" && typeof plugin.server === "function") ok("opencode: default export is the V1+V2 object with id, setup, and server")
  else bad("opencode: default export is the V1+V2 object with id, setup, and server", exportNames.join(","))

  const prompts = []
  const client = { session: { promptAsync: async (req) => { prompts.push(req); return {} } } }
  const hooks = await plugin.server({ client, directory: process.cwd() })
  const before = (tool, args) => hooks["tool.execute.before"]({ tool, sessionID: "ses_1", callID: "call_1" }, { args })

  let r = await blocked(() => before("edit", { filePath: "tests/a.test.ts", oldString: "a", newString: "b" }))
  r && r.includes("Protected path") ? ok("opencode: edit of a test is blocked") : bad("opencode: edit of a test is blocked", String(r))
  r = await blocked(() => before("edit", { filePath: path.resolve("tests/a.test.ts"), oldString: "a", newString: "b" }))
  r && r.includes("Protected path") ? ok("opencode: edit of a test by absolute path is blocked") : bad("opencode: edit of a test by absolute path is blocked", String(r))
  r = await blocked(() => before("write", { filePath: "tests/new.test.ts", content: "x" }))
  r && r.includes("Protected path") ? ok("opencode: write of a new test is blocked") : bad("opencode: write of a new test is blocked", String(r))
  r = await blocked(() => before("write", { filePath: ".opencode/plugins/agent-verification.js", content: "x" }))
  r && r.includes("Protected path") ? ok("opencode: write to .opencode/plugins is blocked") : bad("opencode: write to .opencode/plugins is blocked", String(r))
  r = await blocked(() => before("apply_patch", { patchText: "*** Begin Patch\n*** Update File: src/index.ts\n@@\n-a\n+b\n*** Update File: tests/a.test.ts\n@@\n-a\n+b\n*** End Patch" }))
  r && r.includes("Protected path") ? ok("opencode: apply_patch touching a test is blocked") : bad("opencode: apply_patch touching a test is blocked", String(r))
  r = await blocked(() => before("apply_patch", { patchText: "*** Begin Patch\n*** Update File: src/index.ts\n*** Move to: tests/index.ts\n@@\n-a\n+b\n*** End Patch" }))
  r && r.includes("Protected path") ? ok("opencode: apply_patch moving a file into tests is blocked") : bad("opencode: apply_patch moving a file into tests is blocked", String(r))
  r = await blocked(() => before("edit", { filePath: "src/index.ts", oldString: "a", newString: "b" }))
  r === null ? ok("opencode: edit of a source file is allowed") : bad("opencode: edit of a source file is allowed", r)
  r = await blocked(() => before("apply_patch", { patchText: "*** Begin Patch\n*** Update File: src/index.ts\n@@\n-a\n+b\n*** End Patch" }))
  r === null ? ok("opencode: apply_patch on source only is allowed") : bad("opencode: apply_patch on source only is allowed", r)
  r = await blocked(() => before("read", { filePath: "tests/a.test.ts" }))
  r === null ? ok("opencode: read of a test is allowed") : bad("opencode: read of a test is allowed", r)
  r = await blocked(() => before("edit", { oldString: "a" }))
  r && r.includes("no file path") ? ok("opencode: edit without filePath fails closed") : bad("opencode: edit without filePath fails closed", String(r))
  r = await blocked(() => before("apply_patch", {}))
  r && r.includes("no patchText") ? ok("opencode: apply_patch without patchText fails closed") : bad("opencode: apply_patch without patchText fails closed", String(r))

  process.env.ALLOW_PROTECTED_TEST_EDITS = "1"
  r = await blocked(() => before("edit", { filePath: "tests/a.test.ts" }))
  r === null ? ok("opencode: ALLOW_PROTECTED_TEST_EDITS=1 allows a test edit") : bad("opencode: ALLOW_PROTECTED_TEST_EDITS=1 allows a test edit", r)
  delete process.env.ALLOW_PROTECTED_TEST_EDITS

  const saved = process.env.AGENT_VERIFICATION_SCRIPTS
  process.env.AGENT_VERIFICATION_SCRIPTS = "/nonexistent/agent-verification"
  const moved = ["protect-tests.sh", "run-gate.sh"]
  // Hide the sibling scripts by pointing the lookup at a missing dir only if no other candidate exists.
  r = await blocked(() => before("edit", { filePath: "src/index.ts" }))
  r && r.includes("could not check") ? ok("opencode: missing guard scripts fail closed") : bad("opencode: missing guard scripts fail closed", String(r))
  if (saved === undefined) delete process.env.AGENT_VERIFICATION_SCRIPTS; else process.env.AGENT_VERIFICATION_SCRIPTS = saved
  void moved

  const idle = (id) => hooks.event({ event: { type: "session.idle", properties: { sessionID: id } } })
  const fs = await import("node:fs")
  fs.writeFileSync("state.txt", "FAIL\n")
  await idle("ses_gate")
  prompts.length === 1 && prompts[0].path.id === "ses_gate" && prompts[0].body.parts[0].text.includes("Gate failed")
    ? ok("opencode: failing gate at session.idle is sent back to the session")
    : bad("opencode: failing gate at session.idle is sent back to the session", JSON.stringify(prompts))
  await idle("ses_gate")
  prompts.length === 1 ? ok("opencode: a second failing idle in a row is not sent again") : bad("opencode: a second failing idle in a row is not sent again", String(prompts.length))
  fs.writeFileSync("state.txt", "OK\n")
  await idle("ses_gate")
  fs.writeFileSync("state.txt", "FAIL\n")
  await idle("ses_gate")
  prompts.length === 2 ? ok("opencode: after a passing gate, the next failure is sent again") : bad("opencode: after a passing gate, the next failure is sent again", String(prompts.length))
  fs.writeFileSync("state.txt", "OK\n")
  await hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_gate", status: { type: "busy" } } } })
  prompts.length === 2 ? ok("opencode: other events do not run the gate") : bad("opencode: other events do not run the gate", String(prompts.length))

  fs.rmSync(".agent-gate")
  await idle("ses_nogate")
  prompts.length === 3 && prompts[2].body.parts[0].text.includes("No gate configured")
    ? ok("opencode: missing .agent-gate is sent back with the setup message")
    : bad("opencode: missing .agent-gate is sent back with the setup message", JSON.stringify(prompts.at(-1)))
  fs.writeFileSync(".agent-gate", "grep -qx OK state.txt\n")
}

  // ---------- OpenCode V2 ----------
  {
    const v2prompts = []
    const queue = []
    let wake
    const push = (e) => { queue.push(e); if (wake) { wake(); wake = null } }
    let toolHook
    const controllerSeen = []
    const ctx = {
      location: { directory: process.cwd() },
      tool: { hook: async (name, cb) => { if (name === "execute.before") toolHook = cb; return { dispose() {} } } },
      event: { subscribe: ({ signal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          controllerSeen.push(signal)
          while (!signal || !signal.aborted) {
            while (queue.length) yield queue.shift()
            await new Promise((res) => { wake = res; if (signal) signal.addEventListener("abort", res, { once: true }) })
          }
        },
      }) },
      session: { prompt: async (req) => { v2prompts.push(req); return {} } },
    }
    const cleanup = await ocPlugin.setup(ctx)
    const tick = () => new Promise((res) => setTimeout(res, 50))
    typeof toolHook === "function" ? ok("opencode v2: setup registers execute.before") : bad("opencode v2: setup registers execute.before")
    const v2before = async (tool, input) => { try { await toolHook({ tool, input, sessionID: "ses_1" }); return null } catch (e) { return String(e.message || e) } }
    let q = await v2before("edit", { path: "tests/a.test.ts", oldString: "a", newString: "b" })
    q && q.includes("Protected path") ? ok("opencode v2: edit of a test (path) is blocked") : bad("opencode v2: edit of a test (path) is blocked", String(q))
    q = await v2before("write", { path: path.resolve("tests/new.test.ts"), content: "x" })
    q && q.includes("Protected path") ? ok("opencode v2: write of a new test is blocked") : bad("opencode v2: write of a new test is blocked", String(q))
    q = await v2before("patch", { patchText: "*** Begin Patch\n*** Delete File: tests/a.test.ts\n*** End Patch" })
    q && q.includes("Protected path") ? ok("opencode v2: patch deleting a test is blocked") : bad("opencode v2: patch deleting a test is blocked", String(q))
    q = await v2before("edit", { path: "src/index.ts", oldString: "a", newString: "b" })
    q === null ? ok("opencode v2: edit of a source file is allowed") : bad("opencode v2: edit of a source file is allowed", q)
    q = await v2before("edit", { oldString: "a" })
    q && q.includes("no file path") ? ok("opencode v2: edit without a path fails closed") : bad("opencode v2: edit without a path fails closed", String(q))
    q = await v2before("read", { path: "tests/a.test.ts" })
    q === null ? ok("opencode v2: read of a test is allowed") : bad("opencode v2: read of a test is allowed", q)

    const fs2 = await import("node:fs")
    fs2.writeFileSync("state.txt", "FAIL\n")
    push({ type: "session.execution.succeeded", data: { sessionID: "ses_v2" } })
    await tick()
    v2prompts.length === 1 && v2prompts[0].sessionID === "ses_v2" && v2prompts[0].text.includes("Gate failed")
      ? ok("opencode v2: failing gate at session.execution.succeeded is sent back")
      : bad("opencode v2: failing gate at session.execution.succeeded is sent back", JSON.stringify(v2prompts))
    push({ type: "session.execution.succeeded", data: { sessionID: "ses_v2" } })
    await tick()
    v2prompts.length === 1 ? ok("opencode v2: a second failing end in a row is not sent again") : bad("opencode v2: a second failing end in a row is not sent again", String(v2prompts.length))
    fs2.writeFileSync("state.txt", "OK\n")
    push({ type: "session.idle", data: { sessionID: "ses_v2" } })
    await tick()
    fs2.writeFileSync("state.txt", "FAIL\n")
    push({ type: "session.idle", data: { sessionID: "ses_v2" } })
    await tick()
    v2prompts.length === 2 ? ok("opencode v2: session.idle also runs the gate, and a failure after a pass is sent") : bad("opencode v2: session.idle also runs the gate, and a failure after a pass is sent", String(v2prompts.length))
    push({ type: "session.execution.started", data: { sessionID: "ses_v2" } })
    await tick()
    v2prompts.length === 2 ? ok("opencode v2: other events do not run the gate") : bad("opencode v2: other events do not run the gate", String(v2prompts.length))
    fs2.writeFileSync("state.txt", "OK\n")
    if (typeof cleanup === "function") cleanup()
    await tick()
  }

// ---------- Pi ----------
{
  const mod = await import(pathToFileURL(path.join(A, "pi-extension.ts")).href)
  typeof mod.default === "function" ? ok("pi: module default-exports an extension function") : bad("pi: module default-exports an extension function")
  const handlers = {}
  mod.default({ on: (name, fn) => { handlers[name] = fn } })
  handlers.tool_call && handlers.agent_before_settle ? ok("pi: registers tool_call and agent_before_settle") : bad("pi: registers tool_call and agent_before_settle", Object.keys(handlers).join(","))
  const ctx = { cwd: process.cwd() }
  const call = (toolName, input) => handlers.tool_call({ type: "tool_call", toolName, toolCallId: "t1", input }, ctx)
  const isBlocked = (r) => r && r.block === true

  let r = await call("edit", { path: "tests/a.test.ts", edits: [{ oldText: "a", newText: "b" }] })
  isBlocked(r) && r.reason.includes("Protected path") ? ok("pi: edit of a test is blocked") : bad("pi: edit of a test is blocked", JSON.stringify(r))
  r = await call("edit", { path: path.resolve("tests/a.test.ts"), edits: [] })
  isBlocked(r) ? ok("pi: edit of a test by absolute path is blocked") : bad("pi: edit of a test by absolute path is blocked", JSON.stringify(r))
  r = await call("write", { path: "tests/new.test.ts", content: "x" })
  isBlocked(r) ? ok("pi: write of a new test is blocked") : bad("pi: write of a new test is blocked", JSON.stringify(r))
  r = await call("write", { path: ".pi/extensions/agent-verification.ts", content: "x" })
  isBlocked(r) ? ok("pi: write to .pi/extensions is blocked") : bad("pi: write to .pi/extensions is blocked", JSON.stringify(r))
  r = await call("write", { path: ".pi/settings.json", content: "{}" })
  isBlocked(r) ? ok("pi: write to .pi/settings.json is blocked") : bad("pi: write to .pi/settings.json is blocked", JSON.stringify(r))
  r = await call("edit", { path: "src/index.ts", edits: [{ oldText: "a", newText: "b" }] })
  !isBlocked(r) ? ok("pi: edit of a source file is allowed") : bad("pi: edit of a source file is allowed", JSON.stringify(r))
  r = await call("read", { path: "tests/a.test.ts" })
  !isBlocked(r) ? ok("pi: read of a test is allowed") : bad("pi: read of a test is allowed", JSON.stringify(r))
  r = await call("edit", { edits: [] })
  isBlocked(r) && r.reason.includes("no path") ? ok("pi: edit without path fails closed") : bad("pi: edit without path fails closed", JSON.stringify(r))

  process.env.ALLOW_PROTECTED_TEST_EDITS = "1"
  r = await call("edit", { path: "tests/a.test.ts", edits: [] })
  !isBlocked(r) ? ok("pi: ALLOW_PROTECTED_TEST_EDITS=1 allows a test edit") : bad("pi: ALLOW_PROTECTED_TEST_EDITS=1 allows a test edit", JSON.stringify(r))
  delete process.env.ALLOW_PROTECTED_TEST_EDITS

  const saved = process.env.AGENT_VERIFICATION_SCRIPTS
  process.env.AGENT_VERIFICATION_SCRIPTS = "/nonexistent/agent-verification"
  r = await call("edit", { path: "src/index.ts", edits: [] })
  isBlocked(r) && r.reason.includes("could not check") ? ok("pi: missing guard scripts fail closed") : bad("pi: missing guard scripts fail closed", JSON.stringify(r))
  if (saved === undefined) delete process.env.AGENT_VERIFICATION_SCRIPTS; else process.env.AGENT_VERIFICATION_SCRIPTS = saved

  const fs = await import("node:fs")
  const settle = () => handlers.agent_before_settle({ type: "agent_before_settle", entries: [], continue: false }, ctx)
  fs.writeFileSync("state.txt", "FAIL\n")
  r = await settle()
  r && r.continue === true && r.entries.length === 1 && r.entries[0].type === "custom_message" && r.entries[0].content.includes("Gate failed")
    ? ok("pi: failing gate at agent_before_settle asks for one more turn with the failure")
    : bad("pi: failing gate at agent_before_settle asks for one more turn with the failure", JSON.stringify(r))
  r = await settle()
  !r ? ok("pi: a second failing settle in a row does not continue again") : bad("pi: a second failing settle in a row does not continue again", JSON.stringify(r))
  fs.writeFileSync("state.txt", "OK\n")
  r = await settle()
  !r ? ok("pi: passing gate lets the agent settle") : bad("pi: passing gate lets the agent settle", JSON.stringify(r))
  fs.writeFileSync("state.txt", "FAIL\n")
  r = await settle()
  r && r.continue === true ? ok("pi: after a passing gate, the next failure continues again") : bad("pi: after a passing gate, the next failure continues again", JSON.stringify(r))
  fs.writeFileSync("state.txt", "OK\n")

  fs.rmSync(".agent-gate")
  mod.default({ on: (name, fn) => { handlers[name] = fn } })
  r = await settle()
  r && r.continue === true && r.entries[0].content.includes("No gate configured")
    ? ok("pi: missing .agent-gate continues once with the setup message")
    : bad("pi: missing .agent-gate continues once with the setup message", JSON.stringify(r))
  fs.writeFileSync(".agent-gate", "grep -qx OK state.txt\n")
}

console.log(`plugin adapters: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
