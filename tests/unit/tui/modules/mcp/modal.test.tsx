/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
const { testRender } = await import("../../../../helpers/tui-render.js")
const { createSignal, createRoot } = await import("solid-js")
const { ThemeProvider, useTheme } = await import("../../../../../src/tui/context/theme.js")
const { McpModal } = await import("../../../../../src/tui/modules/mcp/modal.js")
const { createMcpList } = await import("../../../../../src/tui/modules/mcp/list.js")
const { createMcpSurface } = await import("../../../../../src/tui/modules/mcp/surface.js")
const { createModalStack } = await import("../../../../../src/tui/components/modal-stack.js")
const { createTextAttributes } = await import("@opentui/core")
import { mcpDomain, type McpStatusRow } from "../../../../../src/protocol/modules/mcp.js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import { runtimeDispatch } from "../../../../helpers/runtime-dispatch.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { TuiControllerHost } from "../../../../../src/tui/tui-module.js"

const global: McpStatusRow = { name: "work", status: "needs_auth", toolCount: 0, definitionScope: "global", enabledScope: "global", enabled: true, hasGlobalFallback: false, expected: "reviewed" }

describe("MCP modal", () => {
  test("renders scope, sibling controls, pointer disable and Cancel-first review with one footer", async () => {
    const [rows, setRows] = createSignal<readonly McpStatusRow[]>([global])
    const [hydrated, setHydrated] = createSignal(false)
    const commands: FrontendMutation[] = []
    const result = Promise.withResolvers<{ ok: true }>()
    const read = moduleDomainReader((domain) => domain.domain === mcpDomain.domain && hydrated() ? { servers: rows(), claudeAiConnectors: false } : undefined)
    const answered = (request: FrontendMutation) => { commands.push(request); return result.promise }
    const dispatch = runtimeDispatch({ "mcp.authenticate": answered, "mcp.reconnect": answered, "mcp.setEnabled": answered, "mcp.remove": answered })
    let list: ReturnType<typeof createMcpList> | undefined
    let colors: ReturnType<typeof useTheme>["theme"] | undefined
    function Harness() {
      colors = useTheme().theme
      list = createMcpList({ read, client: { dispatch }, projectRoot: () => "/work/flow", showToast: () => {}, close: () => {} })
      return <McpModal list={list} />
    }
    const rendered = await testRender(() => <ThemeProvider mode="dark"><Harness /></ThemeProvider>, { width: 80, height: 30 })
    const press = async (label: string) => {
      const lines = rendered.captureCharFrame().split("\n")
      const y = lines.findLastIndex((line) => line.includes(label))
      if (y < 0) throw new Error(`Missing control ${label}\n${rendered.captureCharFrame()}`)
      const x = lines[y]!.indexOf(label)
      await rendered.mockMouse.pressDown(x, y)
      await rendered.mockMouse.release(x, y)
      await rendered.renderOnce()
    }
    try {
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("Loading MCP servers...")
      expect(rendered.captureCharFrame()).not.toContain("No MCP servers configured.")
      expect(rendered.captureSpans().lines.flatMap((line) => line.spans).some((span) => span.text.includes("Loading MCP servers...") && span.fg.equals(colors!.textMuted))).toBe(true)
      list!.key({ name: "down" })
      list!.key({ name: "enter" })
      expect(commands).toEqual([])
      setRows([])
      setHydrated(true)
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("No MCP servers configured.")
      setRows([global])
      await rendered.renderOnce()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("Global")
      expect(frame).toContain("enter  Authenticate")
      expect(frame).not.toContain("Reconnect")
      expect(frame).toContain("e      Disable in all projects")
      expect(frame).toContain("p      Disable in flow")
      expect(frame.split("\n").find((line) => line.includes("Global server"))?.indexOf("Global server")).toBe(frame.split("\n").find((line) => line.includes("> work"))!.indexOf("> work") + 2)
      expect(frame.match(/navigate/g)).toHaveLength(1)
      if (!colors || !list) throw new Error("Harness did not mount")
      const spans = rendered.captureSpans().lines.flatMap((line) => line.spans)
      expect(spans.some((span) => span.text.includes("authentication required") && span.fg.equals(colors!.warning))).toBe(true)
      expect(spans.some((span) => span.text.includes("> work") && span.fg.equals(colors!.primary))).toBe(true)
      expect(spans.some((span) => span.text === "Remove" && span.fg.equals(colors!.error))).toBe(true)
      const blink = createTextAttributes({ blink: true })
      expect(spans.every((span) => (span.attributes & blink) === 0)).toBe(true)
      rendered.resize(30, 30)
      await rendered.renderOnce()
      const narrow = rendered.captureCharFrame().split("\n")
      const menuTop = narrow.findIndex((line) => line.includes("enter  Authenticate"))
      expect(narrow.slice(menuTop + 1, menuTop + 5).map((line) => line.match(/│\s+(\S+)\s/)?.[1])).toEqual(["e", "p", "t", "d"])
      expect(narrow[menuTop + 4]).toContain("Remove")
      rendered.resize(80, 30)
      await rendered.renderOnce()
      await press("Disable in all projects")
      expect(commands).toEqual([{ type: "mcp.setEnabled", server: "work", scope: "global", enabled: false, expected: "reviewed" }])
      expect(rendered.captureCharFrame()).toContain("Disabling work...")
      expect(rendered.captureCharFrame()).not.toContain("Working...")
      expect(rendered.captureCharFrame()).toContain("esc/q close")
      result.resolve({ ok: true })
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      await rendered.renderOnce()
      await press("Remove")
      expect(rendered.captureCharFrame()).toContain("Remove global server")
      expect(rendered.captureCharFrame()).toContain("> Cancel")
      expect(rendered.captureCharFrame()).toContain("enter choose")
      expect(rendered.captureCharFrame().match(/esc cancel/g)).toHaveLength(1)
      expect(commands).toHaveLength(1)
      await press("Cancel")
      expect(commands).toHaveLength(1)
      expect(list.review()).toBeUndefined()
      await press("Remove")
      await press(" Remove ")
      expect(commands.at(-1)).toEqual({ type: "mcp.remove", server: "work", scope: "global", expected: "reviewed" })
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      setRows([{ ...global, name: "long-server-name-".repeat(8), status: "disabled", enabled: false, definitionScope: "project", enabledScope: "project", hasGlobalFallback: true }])
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("e  Enable in flow")
      expect(rendered.captureCharFrame()).toContain("disabled")
      expect(rendered.captureCharFrame()).toContain("Project")
      list.remove()
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("inherited global")
      expect(rendered.captureCharFrame()).toContain("esc cancel")
      list.cancel()
      setRows([{ ...global, name: "long-server-name-".repeat(8), status: "failed", error: "Connection failed", enabledScope: "project" }])
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("Global server · project enabled override")
      expect(rendered.captureCharFrame()).toContain("e        Disable in flow")
      expect(rendered.captureCharFrame()).toContain("failed: Connection failed")
      expect(rendered.captureCharFrame()).not.toContain("p  ")
      expect(rendered.captureCharFrame()).not.toContain("enter  Authenticate")
      expect(rendered.captureCharFrame()).toContain("enter/r  Reconnect")
      setRows([global, { ...global, name: "c-failed", status: "failed", error: "Connection failed. Check the server settings and try again." }])
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).not.toContain("try again.")
      list.key({ name: "down" })
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("c-failed")
      expect(rendered.captureCharFrame()).toContain("failed: Connection failed")
      const warning = rendered.captureSpans().lines.flatMap((line) => line.spans)
        .filter((span) => span.fg.equals(colors!.warning)).map((span) => span.text.trim()).join(" ")
      expect(warning).toContain("Connection failed. Check the server settings and try again.")
      expect(rendered.captureCharFrame()).toContain("Remove")
      await press("Reconnect")
      expect(commands.at(-1)).toEqual({ type: "mcp.reconnect", server: "c-failed" })
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      await press("c-failed")
      expect(commands.at(-1)).toEqual({ type: "mcp.reconnect", server: "c-failed" })
      expect(commands.filter((command) => command.type === "mcp.reconnect")).toHaveLength(2)
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      const longName = "long-server-name-".repeat(8)
      setRows([{ ...global, name: longName }])
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("authentication required")
      await press("Authenticate")
      expect(commands.at(-1)).toEqual({ type: "mcp.authenticate", server: longName })
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      setRows(Array.from({ length: 20 }, (_, index) => ({ ...global, name: `server-${index}`, status: "ready" as const })))
      list.select(19)
      await rendered.renderOnce()
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("> server-19")
      expect(rendered.captureCharFrame().match(/navigate/g)).toHaveLength(1)
      list.select(0)
      await rendered.flush()
      for (let index = 0; index < 12; index++) { await rendered.mockMouse.scroll(10, 10, "down"); await rendered.flush() }
      const visibleServer = () => rendered.captureCharFrame().split("\n").flatMap((text, y) => /server-\d/.test(text) ? [{ text, y }] : [])[0]
      const anchor = visibleServer()
      expect(anchor).toBeDefined()
      expect(rendered.captureCharFrame()).not.toContain("> server-0 ")
      setRows((held) => held.map((row) => ({ ...row })))
      await rendered.flush()
      expect(visibleServer()).toEqual(anchor)
      setRows((held) => [{ ...global, name: "inserted", status: "ready" }, ...held.map((row) => row.name === "server-0" ? { ...row, status: "needs_auth" as const } : row)])
      await rendered.flush()
      expect(list.selected()?.name).toBe("server-0")
      expect(visibleServer()).toEqual(anchor)
      setRows((held) => held.filter((row) => row.name !== "inserted").map((row) => row.name === "server-0" ? { ...row, status: "failed" as const } : row))
      await rendered.flush()
      expect(visibleServer()).toEqual(anchor)
      list.key({ name: "down" })
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("> server-1 ")
      setRows([])
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("No MCP servers configured.")
      expect(rendered.captureCharFrame().match(/navigate/g)).toHaveLength(1)
    } finally { rendered.renderer.destroy() }
  })
  test("renders a Claude server with its client detail, its reason, its sign-in label and the client switch", async () => {
    const commands: FrontendMutation[] = []
    const slack: McpStatusRow = { ...global, name: "slack", enabledScope: "project", client: { kind: "claude", source: "built-in", service: "Slack", reason: "Slack only accepts approved apps" } }
    const notes: McpStatusRow = { ...global, name: "notes", status: "ready", definitionScope: "project", enabledScope: "project" }
    const [rows, setRows] = createSignal<readonly McpStatusRow[]>([slack, notes])
    const read = moduleDomainReader((domain) => domain.domain === mcpDomain.domain ? { servers: rows(), claudeAiConnectors: false } : undefined)
    const dispatch = runtimeDispatch({ "mcp.setClient": async (request: FrontendMutation) => { commands.push(request); return { ok: true } } })
    let list: ReturnType<typeof createMcpList> | undefined
    function Harness() {
      list = createMcpList({ read, client: { dispatch }, projectRoot: () => "/work/flow", showToast: () => {}, close: () => {} })
      return <McpModal list={list} />
    }
    // A terminal of 100 columns gives the widest modal, 72 columns, where the scope detail of a global server with a
    // project enabled override leaves the client detail no room after it.
    const rendered = await testRender(() => <ThemeProvider mode="dark"><Harness /></ThemeProvider>, { width: 100, height: 40 })
    try {
      await rendered.renderOnce()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("Connects through Claude · Global server")
      const lines = frame.split("\n")
      const text = lines.map((line) => line.replace(/[│ ]+$/u, "").replace(/^[│ ]+/u, ""))
      const first = text.findIndex((line) => line.startsWith("Slack only accepts"))
      const last = text.findIndex((line) => line.endsWith("not Flywheel."))
      expect(text.slice(first, last + 1).join(" ")).toBe("Slack only accepts approved apps, so Flywheel connects through Claude. Slack's sign-in page will name Claude, not Flywheel.")
      // The list is exactly as tall as its rows: the first server stays in view, no blank row follows the reason, and
      // the next server follows the last action.
      expect(text[first - 2]).toStartWith("> slack")
      expect(text[last + 1]).toStartWith("enter  Sign in with Claude")
      expect(frame).toContain("c      Use Flywheel as client")
      const next = text.findIndex((line) => line.startsWith("d      Remove")) + 1
      expect(text[next]).toStartWith("notes")
      expect(text[next + 1]).toBe("Project server")
      expect(text[next + 3]).toContain("navigate")
      const y = lines.findIndex((line) => line.includes("Use Flywheel as client"))
      await rendered.mockMouse.pressDown(lines[y]!.indexOf("Use Flywheel"), y)
      await rendered.mockMouse.release(lines[y]!.indexOf("Use Flywheel"), y)
      expect(commands).toEqual([{ type: "mcp.setClient", server: "slack", scope: "global", client: "flywheel", expected: "reviewed" }])
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      setRows([{ ...slack, status: "ready", client: { kind: "flywheel" } }])
      await rendered.renderOnce()
      const flywheel = rendered.captureCharFrame()
      expect(flywheel).not.toContain("Connects through")
      expect(flywheel).toContain("c  Use Claude as client")
    } finally { rendered.renderer.destroy() }
  })
  test("shows a description on its row and edits it in a field under the list", async () => {
    const commands: FrontendMutation[] = []
    const row: McpStatusRow = { ...global, status: "ready", description: "Tickets" }
    const read = moduleDomainReader((domain) => domain.domain === mcpDomain.domain ? { servers: [row, { ...row, name: "plain", description: undefined }], claudeAiConnectors: false } : undefined)
    const dispatch = runtimeDispatch({ "mcp.setDescription": async (request: FrontendMutation) => { commands.push(request); return { ok: true } } })
    let list: ReturnType<typeof createMcpList> | undefined
    let colors: ReturnType<typeof useTheme>["theme"] | undefined
    function Harness() {
      colors = useTheme().theme
      list = createMcpList({ read, client: { dispatch }, projectRoot: () => "/work/flow", showToast: () => {}, close: () => {} })
      return <McpModal list={list} />
    }
    const rendered = await testRender(() => <ThemeProvider mode="dark"><Harness /></ThemeProvider>, { width: 100, height: 40 })
    try {
      await rendered.renderOnce()
      const lines = () => rendered.captureCharFrame().split("\n")
      const press = async (label: string) => {
        const y = lines().findIndex((line) => line.includes(label))
        await rendered.mockMouse.pressDown(lines()[y]!.indexOf(label), y)
        await rendered.mockMouse.release(lines()[y]!.indexOf(label), y)
        await rendered.renderOnce()
      }
      expect(rendered.captureCharFrame()).not.toContain("Global server · Tickets")
      const factLine = lines().findIndex((line) => line.includes("Global server"))
      expect(lines()[factLine + 1]).toContain("Tickets")
      expect(lines()[factLine + 1]!.indexOf("Tickets")).toBe(lines()[factLine]!.indexOf("Global server"))
      expect(rendered.captureSpans().lines[factLine + 1]?.spans.some((span) => span.text.includes("Tickets") && span.fg.equals(colors!.textMuted))).toBe(true)
      await press("Edit description")
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("Server description: work")
      expect(frame).toContain("One line that agents read when they choose tools.")
      expect(frame).toContain("enter save · esc cancel")
      expect(frame).not.toContain("d  Remove")
      // The field is in the box that the other value fields use.
      const field = lines().findIndex((line) => line.includes("│ Tickets"))
      expect(lines()[field - 1]).toContain("╭──")
      expect(lines()[field + 1]).toContain("╰──")
      list?.paste("x".repeat(153))
      await rendered.renderOnce()
      const fits = lines()
      expect(fits.join("\n")).toContain("> Save")
      list?.paste("x".repeat(11))
      await rendered.renderOnce()
      expect(rendered.captureSpans().lines.flatMap((line) => line.spans).some((span) => span.text.includes("Use at most 160 characters; this text has 171.") && span.fg.equals(colors!.error))).toBe(true)
      expect(lines()).toHaveLength(fits.length)
      expect(lines().findIndex((line) => line.includes("Save"))).toBe(fits.findIndex((line) => line.includes("Save")))
      expect(rendered.captureCharFrame()).not.toContain("> Save")
      await press("Save")
      expect(commands).toEqual([])
      await press("Cancel")
      expect(rendered.captureCharFrame()).not.toContain("Server description")
      list?.select(1)
      await rendered.renderOnce()
      await press("Add description")
      list?.paste("Notes")
      await press("Save")
      expect(commands).toEqual([{ type: "mcp.setDescription", server: "plain", description: "Notes", expected: "reviewed" }])
    } finally { rendered.renderer.destroy() }
  })
  test.each([100, 44])("a 160-character description wraps in full on the selected row and is cut with a mark on the others, at %d columns", async (width) => {
    const description = `${"Orders and refunds of the shop ".repeat(5)}today`
    expect(description).toHaveLength(160)
    const row: McpStatusRow = { ...global, status: "ready", description }
    const read = moduleDomainReader((domain) => domain.domain === mcpDomain.domain ? { servers: [row, { ...row, name: "plain", description: undefined }], claudeAiConnectors: false } : undefined)
    let list: ReturnType<typeof createMcpList> | undefined
    function Harness() {
      list = createMcpList({ read, client: { dispatch: runtimeDispatch({}) }, projectRoot: () => "/work/flow", showToast: () => {}, close: () => {} })
      return <McpModal list={list} />
    }
    const rendered = await testRender(() => <ThemeProvider mode="dark"><Harness /></ThemeProvider>, { width, height: 60 })
    try {
      await rendered.renderOnce()
      const text = () => rendered.captureCharFrame().split("\n").map((line) => line.replace(/[│ ]+$/u, "").replace(/^[│ ]+/u, ""))
      /** The lines of one row after its facts, up to its first action, the next row, or the end of the list. */
      const shown = (name: string) => {
        const lines = text()
        const rest = lines.slice(lines.findIndex((line) => line.replace("> ", "").startsWith(`${name} `)) + 2)
        return rest.slice(0, rest.findIndex((line) => line === "" || line.startsWith("e  Disable") || line.includes(" ready ")))
      }
      expect(shown("work").join(" ")).toBe(description)
      list?.select(1)
      await rendered.renderOnce()
      const [cut = "", ...rest] = shown("work")
      expect(rest).toEqual([])
      expect(cut).toEndWith("...")
      expect(description).toStartWith(cut.slice(0, -3))
      list?.select(0)
      await rendered.renderOnce()
      expect(shown("work").join(" ")).toBe(description)
      // The list counts every line of the description, so the last action stays in view.
      expect(text().filter((line) => line.startsWith("d  Remove"))).toHaveLength(1)
      list?.describe()
      await rendered.renderOnce()
      const buttons = text().findIndex((line) => line.includes("Cancel"))
      list?.paste("x")
      await rendered.renderOnce()
      expect(text().join(" ")).toContain("Use at most 160 characters; this text has 161.")
      expect(text().findIndex((line) => line.includes("Cancel"))).toBe(buttons)
    } finally { rendered.renderer.destroy() }
  })
  test("renders the claude.ai connectors switch above the list and a connector row whose repair is Reconnect, with no sign-in, Remove or client switch", async () => {
    const commands: FrontendMutation[] = []
    const result = Promise.withResolvers<{ ok: true }>()
    const connector: McpStatusRow = { ...global, name: "github", source: { kind: "claude.ai", login: "work@example.com" } }
    const [rows, setRows] = createSignal<readonly McpStatusRow[]>([])
    const [connectors, setConnectors] = createSignal(false)
    const read = moduleDomainReader((domain) => domain.domain === mcpDomain.domain ? { servers: rows(), claudeAiConnectors: connectors() } : undefined)
    const answered = (request: FrontendMutation) => { commands.push(request); return result.promise }
    const dispatch = runtimeDispatch({ "mcp.setClaudeAiConnectors": answered, "mcp.authenticate": answered })
    let list: ReturnType<typeof createMcpList> | undefined
    let colors: ReturnType<typeof useTheme>["theme"] | undefined
    function Harness() {
      colors = useTheme().theme
      list = createMcpList({ read, client: { dispatch }, projectRoot: () => "/work/flow", showToast: () => {}, close: () => {} })
      return <McpModal list={list} />
    }
    const rendered = await testRender(() => <ThemeProvider mode="dark"><Harness /></ThemeProvider>, { width: 100, height: 40 })
    try {
      await rendered.renderOnce()
      if (!colors || !list) throw new Error("Harness did not mount")
      const text = () => rendered.captureCharFrame().split("\n").map((line) => line.replace(/[│ ]+$/u, "").replace(/^[│ ]+/u, ""))
      const lines = text()
      const top = lines.findIndex((line) => line.startsWith("u  Use claude.ai connectors"))
      expect(lines[top]).toBe("u  Use claude.ai connectors  off")
      const empty = lines.indexOf("No MCP servers configured.")
      expect(empty).toBeGreaterThan(top)
      expect(lines.slice(top + 1, empty - 1).join(" ")).toBe("Adds the connectors of your Claude logins (not setup tokens) as MCP servers. Whichever model uses them gets their data.")
      expect(lines.some((line) => line.includes("u connectors"))).toBe(true)
      const spans = () => rendered.captureSpans().lines.flatMap((line) => line.spans)
      expect(spans().some((span) => span.text.startsWith("u ") && span.fg.equals(colors!.primary))).toBe(true)
      expect(spans().some((span) => span.text === "off" && span.fg.equals(colors!.textMuted))).toBe(true)
      expect(spans().some((span) => span.text.includes("Adds the connectors") && span.fg.equals(colors!.textMuted))).toBe(true)
      list.key({ name: "u" })
      expect(commands).toEqual([{ type: "mcp.setClaudeAiConnectors", enabled: true }])
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("Turning on claude.ai connectors...")
      result.resolve({ ok: true })
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      setConnectors(true)
      setRows([connector])
      await rendered.renderOnce()
      expect(text()[top]).toBe("u  Use claude.ai connectors  on")
      expect(spans().some((span) => span.text === "on" && span.fg.equals(colors!.success))).toBe(true)
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("From claude.ai · work@example.com")
      expect(frame).toContain("Sign in to this connector at claude.ai.")
      expect(frame).toContain("enter/r  Reconnect")
      expect(frame).toContain("e        Disable in all projects")
      expect(frame).toContain("p        Disable in flow")
      for (const absent of ["Remove", "Authenticate", "Sign in with Claude", "as client"]) expect(frame).not.toContain(absent)
      list.key({ name: "enter" })
      expect(commands).toHaveLength(1)
      setRows([{ ...connector, status: "failed", error: "Connection failed" }])
      await rendered.renderOnce()
      const failed = rendered.captureCharFrame()
      expect(failed).toContain("enter/r  Reconnect")
      expect(failed).toContain("Manage it at claude.ai.")
      expect(failed).not.toContain("Remove")
      const raw = failed.split("\n")
      const y = raw.findIndex((line) => line.includes("Use claude.ai connectors"))
      await rendered.mockMouse.pressDown(raw[y]!.indexOf("Use claude.ai"), y)
      await rendered.mockMouse.release(raw[y]!.indexOf("Use claude.ai"), y)
      expect(commands.at(-1)).toEqual({ type: "mcp.setClaudeAiConnectors", enabled: false })
    } finally { rendered.renderer.destroy() }
  })
  test("cached opener replaces its opening and ignores old completion after close and reopen", async () => {
    const modal = createModalStack()
    const result = Promise.withResolvers<{ ok: true }>()
    const closing = Promise.withResolvers<{ ok: true }>()
    const commands: FrontendMutation[] = []
    const toasts: unknown[] = []
    const read = moduleDomainReader((domain) => domain.domain === mcpDomain.domain ? { servers: [global], claudeAiConnectors: false } : undefined)
    const answered = (request: FrontendMutation) => { commands.push(request); return commands.length === 3 ? closing.promise : result.promise }
    const dispatch = runtimeDispatch({ "mcp.authenticate": answered, "mcp.setEnabled": answered, "mcp.remove": answered })
    let dispose: () => void = () => {}
    const open = createRoot((release) => {
      dispose = release
      const host: TuiControllerHost = { enabled: () => true, modal, read, clipboard: { copy: async () => "clipboard" }, client: { dispatch, query: async () => { throw new Error("unused query") } }, onLane: fakeLanes().onLane, showToast: (toast) => { toasts.push(toast) }, navigate: { openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} }, foregroundId: () => undefined, contextTokens: () => 0, auth: () => undefined, projectRoot: () => "/scratch", runtimeOpensBrowser: true, appVersion: "0.0.0-test" }
      return createMcpSurface(host)
    })
    const content = () => {
      const element = modal.stack[0]?.element
      return typeof element === "function" ? element() : element
    }
    const rendered = await testRender(() => <ThemeProvider mode="dark">{content()}</ThemeProvider>, { width: 80, height: 30 })
    try {
      open()
      modal.stack[0]?.onKey?.({ name: "enter" })
      expect(commands).toHaveLength(1)
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("Authenticating work...")
      modal.stack[0]?.onKey?.({ name: "escape" })
      expect(modal.stack).toHaveLength(0)
      open()
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("Authenticating work...")
      expect(rendered.captureCharFrame()).toContain("esc/q close")
      expect(rendered.captureCharFrame()).not.toContain("enter  Authenticate")
      modal.stack[0]?.onKey?.({ name: "enter" })
      expect(commands).toHaveLength(1)
      modal.stack[0]?.onKey?.({ name: "d" })
      modal.stack[0]?.onKey?.({ name: "enter" })
      expect(commands).toHaveLength(1)
      expect(modal.stack).toHaveLength(1)
      result.resolve({ ok: true })
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      expect(toasts).toEqual([])
      modal.stack[0]?.onKey?.({ name: "e" })
      expect(commands).toHaveLength(2)
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      modal.stack[0]?.onKey?.({ name: "q" })
      expect(modal.stack).toHaveLength(0)
      open()
      modal.stack[0]?.onKey?.({ name: "enter" })
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("Authenticating work...")
      const lines = rendered.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes("MCP servers"))
      const x = lines[y]!.lastIndexOf("x")
      await rendered.mockMouse.pressDown(x, y)
      await rendered.mockMouse.release(x, y)
      expect(modal.stack).toHaveLength(0)
    } finally { closing.resolve({ ok: true }); rendered.renderer.destroy(); dispose() }
  })
})
