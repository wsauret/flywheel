/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import type { McpStatusRow } from "../../../../../src/protocol/modules/mcp.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { createMcpList } from "../../../../../src/tui/modules/mcp/list.js"
import { McpModal } from "../../../../../src/tui/modules/mcp/modal.js"
import { runtimeDispatch } from "../../../../helpers/runtime-dispatch.js"
import { testRender } from "../../../../helpers/tui-render.js"

describe("MCP rows taller than the list", () => {
  test.each([[60, 20], [44, 16], [80, 18], [60, 40]])("the highlighted server's name shows in every frame and its last action can be reached, at %d by %d", async (width, height) => {
    const names = ["alpha", "beta", "gamma", "delta"]
    const servers = names.map((name): McpStatusRow => ({ name, toolCount: 0, definitionScope: "global", enabledScope: "global", enabled: true, hasGlobalFallback: false, expected: "reviewed", status: "failed", error: "Connection failed. Check the server settings and try again.", description: "Orders and refunds of the shop" }))
    let list!: ReturnType<typeof createMcpList>
    function Harness() {
      list = createMcpList({ read: moduleDomainReader(() => ({ servers, claudeAiConnectors: false })), client: { dispatch: runtimeDispatch({}) }, projectRoot: () => "/work/flow", showToast: () => {}, close: () => {} })
      return <McpModal list={list} />
    }
    const rendered = await testRender(() => <ThemeProvider mode="dark"><Harness /></ThemeProvider>, { width, height })
    try {
      await rendered.flush()
      const hidden: string[] = []
      const check = () => { const name = list.selected()?.name; if (!rendered.captureCharFrame().includes(`> ${name}`)) hidden.push(`${name}`) }
      rendered.renderer.on("frame", check)
      for (const key of [...names.map(() => "down"), ...names.map(() => "up")]) { list.key({ name: key }); await rendered.flush() }
      list.key({ name: "up" })
      await rendered.flush()
      expect(list.selected()?.name).toBe("delta")
      rendered.resize(width, 16)
      await rendered.flush(); await rendered.flush()
      check()
      expect(hidden).toEqual([])
      rendered.renderer.off("frame", check)
      for (let page = 0; page < 20; page++) { list.key({ name: "pagedown" }); await rendered.flush() }
      expect(rendered.captureCharFrame()).toContain("Remove")
      for (let page = 0; page < 20; page++) { list.key({ name: "pageup" }); await rendered.flush() }
      expect(rendered.captureCharFrame()).toContain("alpha")
      list.key({ name: "up" })
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("> gamma")
    } finally { rendered.renderer.destroy() }
  })
})
