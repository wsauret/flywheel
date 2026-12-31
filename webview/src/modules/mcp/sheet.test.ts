import assert from "node:assert/strict"
import { test } from "node:test"
import { actionOwner } from "../../app/tests/action-owner-fixture.js"
import { createMcpMutation } from "./mutation.js"
import { mcpEnabledAction, type McpStatusRow } from "../../../../src/protocol/modules/mcp.js"
import type { ConfirmRequest, PromptRequest } from "../../app/client-context.js"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("sheet-fixture.ts", import.meta.url))], target: "bun", format: "esm",
  plugins: [{ name: "solid-ssr", setup(builder) {
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("ssr"))
  } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const javascript = build.outputs.find((output) => output.kind === "entry-point")
if (javascript === undefined) throw new Error("SSR build produced no JavaScript entry point")
const { renderMcpSheet }: typeof import("./sheet-fixture.js") = await importBuiltModule(javascript)

const interactive = await Bun.build({
  entrypoints: [fileURLToPath(new URL("sheet-interaction-fixture.ts", import.meta.url))], target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{ name: "mcp-sheet-memory-host", setup(builder) {
    builder.onLoad({ filter: /[\\/]focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    builder.onLoad({ filter: /[\\/]client-context\.ts$/ }, () => ({ contents: "export function useClient() { return Reflect.get(globalThis, '__flywheelMcpSheetTestClient') }", loader: "js" }))
    builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
  } }],
})
if (!interactive.success) throw new Error(interactive.logs.map(String).join("\n"))
const interactiveJavascript = interactive.outputs.find((output) => output.kind === "entry-point")
if (interactiveJavascript === undefined) throw new Error("Interactive build produced no JavaScript entry point")
const { mountMcpSheet }: typeof import("./sheet-interaction-fixture.js") = await importBuiltModule(interactiveJavascript)

const row: McpStatusRow = { name: "server", status: "needs_auth", toolCount: 0, definitionScope: "global", enabledScope: "project", enabled: true, hasGlobalFallback: false, expected: "reviewed" }

const noPrompt = async () => { throw new Error("this test asks for no text") }

/** What the dialog does with the person's answer. */
async function submitted(request: PromptRequest, answer: string | undefined): Promise<string | undefined> {
  if (answer !== undefined) await request.submit?.(answer)
  return answer
}

test("a description shows on its row, and the row's prompt saves a changed text and removes an empty one", async () => {
  const mounted = mountMcpSheet([{ ...row, description: "Tickets" }])
  try {
    assert.doesNotMatch(mounted.text(row.name), /Tickets/)
    mounted.header(row.name).click()
    assert.match(mounted.text(row.name), /Tickets/)
    assert.ok(mounted.buttons(row.name).includes("Edit description"))
  } finally { mounted.dispose() }
  const answers = [undefined, "Tickets ", " Orders ", ""]
  const requests: PromptRequest[] = []
  const dispatched: unknown[] = []
  const operation = createMcpMutation({
    actions: actionOwner(), project: () => "repo", report: () => {}, confirm: async () => true,
    prompt: async (request) => { requests.push(request); return submitted(request, answers[requests.length - 1]) },
    dispatch: async (mutation) => { dispatched.push(mutation); return { ok: true } },
  }, () => true, new AbortController().signal)
  for (const _ of answers) await operation.describe({ ...row, description: "Tickets" })
  assert.equal(requests[0]?.initialValue, "Tickets")
  assert.equal(requests[0]?.validate?.("x".repeat(171)), "Use at most 160 characters; this text has 171.")
  assert.equal(requests[0]?.validate?.(""), undefined)
  const saved = { type: "mcp.setDescription", server: "server", expected: "reviewed" }
  assert.deepEqual(dispatched, [{ ...saved, description: "Orders" }, { ...saved, description: "" }])
})

test("the description prompt holds its server's actions, opens once, and does not open after the project left", async () => {
  const answer = Promise.withResolvers<string | undefined>()
  let active = true
  let prompts = 0
  const dispatched: unknown[] = []
  const operation = createMcpMutation({
    actions: actionOwner(), project: () => "repo", report: () => {}, confirm: async () => true,
    prompt: async (request) => { prompts += 1; return submitted(request, await answer.promise) },
    dispatch: async (mutation) => { dispatched.push(mutation); return { ok: true } },
  }, () => active, new AbortController().signal)
  const describing = operation.describe(row)
  void operation.describe(row)
  void operation.enabled(row, mcpEnabledAction(row, "repo"))
  assert.equal(operation.working(row.name), true)
  assert.equal(operation.sending(row.name), false)
  assert.equal(prompts, 1)
  answer.resolve("Orders")
  await describing
  assert.deepEqual(dispatched, [{ type: "mcp.setDescription", server: "server", expected: "reviewed", description: "Orders" }])
  assert.equal(operation.working(row.name), false)
  active = false
  await operation.describe(row)
  assert.equal(prompts, 1)
})

test("a prompt that closes with an error, or answers after the project left, saves nothing", async () => {
  for (const reason of ["closed", "departed"]) {
    const answer = Promise.withResolvers<string | undefined>()
    let active = true
    const dispatched: unknown[] = []
    const operation = createMcpMutation({
      actions: actionOwner((message) => assert.fail(message)), project: () => "repo", report: () => {}, confirm: async () => true,
      prompt: () => answer.promise,
      dispatch: async (mutation) => { dispatched.push(mutation); return { ok: true } },
    }, () => active, new AbortController().signal)
    const describing = operation.describe(row)
    if (reason === "departed") { active = false; answer.resolve("Orders") } else answer.reject(new Error("closed"))
    await describing
    assert.deepEqual(dispatched, [])
    assert.equal(operation.working(row.name), false)
  }
})

test("the open row keeps its controls and reports a failed repair across list updates", async () => {
  const repair = Promise.withResolvers<{ ok: false; error: string }>()
  const server = { ...row, name: "s".repeat(40), status: "failed" as const, error: "offline", description: "d".repeat(160) }
  const mounted = mountMcpSheet([server], false, () => repair.promise)
  try {
    const header = mounted.header(server.name)
    header.click()
    const status = mounted.status(server.name)
    assert.ok(status)
    assert.ok(mounted.text(server.name).includes(server.description))
    mounted.click(server.name, "Reconnect")
    assert.equal(mounted.status(server.name), status)
    assert.match(mounted.text(server.name), /Working/)
    mounted.publish([row, { ...server, error: "retrying" }])
    assert.equal(mounted.header(server.name), header)
    assert.equal(header.properties["aria-expanded"], true)
    assert.match(mounted.text(server.name), /retrying/)
    repair.resolve({ ok: false, error: "Repair refused" })
    await mounted.ready()
    assert.equal(mounted.status(server.name), status)
    assert.match(mounted.text(server.name), /Repair refused/)
    assert.doesNotMatch(mounted.text(server.name), /Working/)
    assert.equal(header.properties["aria-expanded"], true)
    assert.ok(mounted.buttons(server.name).includes("Edit description"))
    header.click()
    assert.deepEqual(mounted.buttons(server.name), ["Reconnect"])
  } finally { mounted.dispose() }
})

test("Remove reviews Cancel-first before dispatch and shares one server action owner", async () => {
  const confirmation = Promise.withResolvers<boolean>()
  const requests: ConfirmRequest[] = []
  const dispatched: unknown[] = []
  const signal = new AbortController()
  const operation = createMcpMutation({
    actions: actionOwner(), project: () => "repo", report: () => {}, prompt: noPrompt,
    confirm: async (request, received) => { requests.push(request); assert.equal(received, signal.signal); return confirmation.promise },
    dispatch: async (mutation) => { dispatched.push(mutation); return { ok: true } },
  }, () => true, signal.signal)
  const removing = operation.remove(row)
  void operation.remove(row)
  void operation.enabled(row, mcpEnabledAction(row, "repo"))
  void operation.authenticate(row)
  assert.equal(operation.working(row.name), true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.destructive, true)
  assert.match(`${requests[0]?.title} ${requests[0]?.detail}`, /all projects/i)
  assert.equal(dispatched.length, 0)
  confirmation.resolve(true)
  await removing
  assert.deepEqual(dispatched, [{ type: "mcp.remove", server: "server", scope: "global", expected: "reviewed" }])
  assert.equal(operation.working(row.name), false)
})

test("cancel, aborted sheet, and project departure refuse delayed removal", async () => {
  for (const reason of ["cancel", "abort", "depart", "escape"]) {
    const deferred = Promise.withResolvers<boolean>()
    const controller = new AbortController()
    let active = true
    const dispatched: unknown[] = []
    const operation = createMcpMutation({
      actions: actionOwner(), project: () => "repo", report: () => {}, prompt: noPrompt,
      confirm: () => deferred.promise,
      dispatch: async (mutation) => { dispatched.push(mutation); return { ok: true } },
    }, () => active, controller.signal)
    const removing = operation.remove(row)
    if (reason === "abort") controller.abort()
    if (reason === "depart") active = false
    if (reason === "escape") deferred.reject(new Error("closed"))
    else deferred.resolve(reason !== "cancel")
    await removing
    assert.deepEqual(dispatched, [])
    assert.equal(operation.working(row.name), false)
  }
})

test("enabled uses exact project override and disabled definition requests and reports saved warnings", async () => {
  const dispatched: unknown[] = []
  const reports: string[] = []
  const operation = createMcpMutation({
    actions: actionOwner(), project: () => "repo", confirm: async () => true, prompt: noPrompt,
    report: (_severity, message) => reports.push(message),
    dispatch: async (mutation) => { dispatched.push(mutation); return { ok: true, warning: "MCP settings were saved, but connections could not fully update. Check their status." } },
  }, () => true, new AbortController().signal)
  await operation.enabled(row, mcpEnabledAction(row, "repo"))
  assert.deepEqual(dispatched, [{ type: "mcp.setEnabled", server: "server", scope: "project", enabled: false, expected: "reviewed" }])
  assert.match(reports[0] ?? "", /saved, but/)
  assert.equal(operation.working(row.name), false)
  const disabled = { ...row, definitionScope: "project", enabled: false } as const
  await operation.enabled(disabled, mcpEnabledAction(disabled, "repo"))
  assert.deepEqual(dispatched[1], { type: "mcp.setEnabled", server: "server", scope: "project", enabled: true, expected: "reviewed" })
})

test("scoped native controls render without interactive row wrappers or private configuration", () => {
  const loading = renderMcpSheet(null)
  assert.match(loading, /aria-busy="true">Reading/)
  assert.doesNotMatch(loading, /No MCP servers configured/)
  const html = renderMcpSheet([
    row,
    { ...row, name: "inherited", status: "ready", toolCount: 1, enabledScope: "global" },
    { ...row, name: "off", status: "disabled", enabled: false, error: "Old failure" },
    { ...row, name: "local", status: "disabled", definitionScope: "project", enabled: false, hasGlobalFallback: true },
    { ...row, name: "failed", status: "failed", error: "Connection failed" },
  ])
  assert.equal((html.match(/>Authenticate<\/button>/g) ?? []).length, 1)
  assert.equal((html.match(/>Reconnect<\/button>/g) ?? []).length, 1)
  assert.match(html, /Connection failed/)
  assert.match(html, /Sign-in needed/)
  assert.match(html, />1 tool</)
  assert.match(html, /Only in repo/)
  assert.match(html, />Turned off in repo only</)
  assert.doesNotMatch(html, /Old failure|Global server|>needs_auth/)
  assert.doesNotMatch(html, />Remove<|role="button"|https?:|Authorization|\/repo/)
  const busy = renderMcpSheet([row, { ...row, name: "other", status: "ready" }], row.name)
  assert.equal((busy.match(/aria-busy="true"/g) ?? []).length, 1)
  assert.match(busy, /Working/)
})

test("Reconnect appears only on a failed row, and pressing it reconnects that server", async () => {
  const mounted = mountMcpSheet([row, { ...row, name: "ready", status: "ready" }, { ...row, name: "failed", status: "failed", error: "Connection failed" }])
  try {
    assert.deepEqual(mounted.buttons(row.name), ["Authenticate"])
    assert.deepEqual(mounted.buttons("ready"), [])
    assert.deepEqual(mounted.buttons("failed"), ["Reconnect"])
    mounted.click("failed", "Reconnect")
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "mcp.reconnect", server: "failed" }])
  } finally { mounted.dispose() }
})

test("a Claude server states its client and reason, signs in with Claude, and switches its client", async () => {
  const slack: McpStatusRow = { ...row, name: "slack", client: { kind: "claude", source: "built-in", service: "Slack", reason: "Slack only accepts approved apps" } }
  const linear: McpStatusRow = { ...row, name: "linear", status: "ready", client: { kind: "flywheel" } }
  const ready = renderMcpSheet([{ ...slack, status: "ready" }])
  assert.match(ready, /Connects through Claude/)
  assert.match(ready, /Slack only accepts approved apps/)
  const html = renderMcpSheet([slack, linear])
  assert.match(html, /Slack only accepts approved apps, so Flywheel connects through Claude\. Slack(&#39;|')s sign-in page will name Claude, not Flywheel\./)
  assert.equal((html.match(/Connects through Claude/g) ?? []).length, 1)
  const mounted = mountMcpSheet([slack, linear])
  try {
    mounted.header("slack").click()
    mounted.header("linear").click()
    assert.deepEqual(mounted.buttons("slack"), ["Sign in with Claude", "Turn off in repo", "Use Flywheel as client", "Add description", "Remove"])
    assert.deepEqual(mounted.buttons("linear"), ["Turn off in repo", "Use Claude as client", "Add description", "Remove"])
    mounted.click("linear", "Use Claude as client")
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "mcp.setClient", server: "linear", scope: "global", client: "claude", expected: "reviewed" }])
  } finally { mounted.dispose() }
})

test("the claude.ai connectors switch states its label, description and state below the list, and a press asks for the opposite state", async () => {
  const off = renderMcpSheet([])
  assert.match(off, /No MCP servers configured/)
  assert.match(off, /Use claude\.ai connectors/)
  assert.match(off, /Adds the connectors of your Claude logins, not of setup tokens\. The model that uses one gets its data\./)
  assert.match(off, /role="switch" aria-checked="false"/)
  assert.ok(off.indexOf("Use claude.ai connectors") > off.indexOf("No MCP servers configured"))
  assert.match(renderMcpSheet([row], undefined, true), /role="switch" aria-checked="true"/)
  const mounted = mountMcpSheet([], true)
  try {
    assert.equal(mounted.connectors().checked, true)
    mounted.connectors().press()
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "mcp.setClaudeAiConnectors", enabled: false }])
  } finally { mounted.dispose() }
})

test("a claude.ai connector states its origin and login, and offers enabled actions and Reconnect but no sign-in, Remove or client switch", async () => {
  const connector: McpStatusRow = { ...row, name: "github", enabledScope: "global", source: { kind: "claude.ai", login: "work@example.com" } }
  const html = renderMcpSheet([connector, { ...connector, name: "drive", status: "ready" }])
  assert.match(html, /work@example\.com · (<!--!\$-->)?From claude\.ai/)
  assert.match(html, /Sign in to this connector at claude\.ai\./)
  assert.doesNotMatch(html, /Manage it at claude\.ai\./)
  const failed: McpStatusRow = { ...connector, name: "failed", status: "failed", error: "Connection failed" }
  const mounted = mountMcpSheet([connector, failed])
  try {
    mounted.header("github").click()
    mounted.header("failed").click()
    // A connector that needs a sign-in reconnects once the person signed in at claude.ai.
    assert.deepEqual(mounted.buttons("github"), ["Reconnect", "Turn off in all projects", "Turn off in repo"])
    assert.deepEqual(mounted.buttons("failed"), ["Reconnect", "Turn off in all projects", "Turn off in repo"])
  } finally { mounted.dispose() }
})

test("different rows remain usable and refused or thrown mutations settle safely", async () => {
  const pending = Promise.withResolvers<{ readonly ok: false; readonly error: string }>()
  const reports: string[] = []
  const requests: unknown[] = []
  const operation = createMcpMutation({
    actions: actionOwner(), project: () => "repo", confirm: async () => true, prompt: noPrompt,
    report: (_severity, message) => reports.push(message),
    dispatch: async (mutation) => {
      requests.push(mutation)
      if ("server" in mutation && mutation.server === row.name) return pending.promise
      throw new Error("private transport details")
    },
  }, () => true, new AbortController().signal)
  const first = operation.enabled(row, mcpEnabledAction(row, "repo"))
  await operation.authenticate({ ...row, name: "other" })
  assert.equal(requests.length, 2)
  assert.equal(operation.working(row.name), true)
  assert.equal(operation.working("other"), false)
  pending.resolve({ ok: false, error: "Saving could not be verified. Check MCP settings before trying again." })
  await first
  assert.match(reports[1] ?? "", /could not be verified/)
  assert.doesNotMatch(reports.join(" "), /private transport/)
  assert.equal(operation.working(row.name), false)
})

test("project Remove explains fallback and preserved credentials; authentication and reconnection stay explicit", async () => {
  const reports: string[] = []
  const dispatched: unknown[] = []
  const operation = createMcpMutation({
    actions: actionOwner(), project: () => "repo", prompt: noPrompt,
    report: (_severity, message) => reports.push(message),
    confirm: async (request) => {
      const review = `${request.title} ${request.detail}`
      assert.match(review, /repo/)
      assert.match(review, /global|all projects/i)
      assert.match(review, /sign-in.*kept/i)
      return true
    },
    dispatch: async (mutation) => { dispatched.push(mutation); return { ok: true } },
  }, () => true, new AbortController().signal)
  await operation.remove({ ...row, definitionScope: "project", hasGlobalFallback: true })
  await operation.authenticate(row)
  await operation.reconnect({ ...row, name: "failed", status: "failed" })
  assert.deepEqual(dispatched, [
    { type: "mcp.remove", server: "server", scope: "project", expected: "reviewed" },
    { type: "mcp.authenticate", server: "server" },
    { type: "mcp.reconnect", server: "failed" },
  ])
  assert.deepEqual(reports, ["server authenticated.", "failed connected."])
})
