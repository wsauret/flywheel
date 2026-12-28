import { createComponent, createRoot, createSignal } from "solid-js"
import type { FrontendMutation } from "../../../../src/protocol/runtime/app-service-types.js"
import type { McpStatusRow } from "../../../../src/protocol/modules/mcp.js"
import { fakeClient, fakeClientActions, fakePanelSettings, fakeViewState } from "../../app/client-context-fixture.js"
import { createElement, insert, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { McpSheet } from "./sheet.js"

/** Mounts the real MCP sheet against an in-memory Solid host, so a test
 *  presses its buttons through their own click handlers. */
export function mountMcpSheet(servers: readonly McpStatusRow[], claudeAiConnectors = false, reconnect: () => Promise<{ ok: false; error: string }> | { ok: true } = () => ({ ok: true })) {
  return createRoot((dispose) => {
    const root = createElement("root")
    const mutations: FrontendMutation[] = []
    const idle = fakeViewState()
    const [rows, publish] = createSignal(servers)
    const settings = fakePanelSettings({ moduleIds: ["mcp"] })
    Reflect.set(globalThis, "__flywheelMcpSheetTestClient", fakeClient({
      state: () => ({ ...idle, projectRoot: "/repo", modules: { ...idle.modules, mcp: { servers: rows(), claudeAiConnectors } }, settings }),
      actions: fakeClientActions(),
      connection: fakeRuntimeConnection({ onDispatch: (mutation) => { mutations.push(mutation) }, mutations: { "mcp.reconnect": reconnect, "mcp.setClient": () => ({ ok: true }), "mcp.setClaudeAiConnectors": () => ({ ok: true }) } }),
      report: () => {},
    }))
    insert(root, createComponent(McpSheet, {}))
    const row = (name: string) => {
      const element = nodes(root).find(node => node.properties.class === "sheet-row-label" && textContent(node) === name)?.closest(".mcp-server")
      if (!element) throw new Error(`Missing row: ${name}`)
      return element
    }
    const header = (name: string) => {
      const element = nodes(row(name)).find(node => node.properties["aria-expanded"] !== undefined)
      if (!element) throw new Error(`Missing disclosure: ${name}`)
      return element
    }
    const rowButtons = (name: string) => nodes(row(name)).filter(node => node.tag === "button" && node !== header(name))
    return {
      publish, header,
      status: (name: string) => nodes(row(name)).find(node => node.properties.role === "status"),
      text: (name: string) => textContent(row(name)),
      dispose: () => { dispose(); Reflect.deleteProperty(globalThis, "__flywheelMcpSheetTestClient") },
      ready: async () => { for (let turn = 0; turn < 8; turn += 1) await Promise.resolve() },
      mutations: () => mutations,
      buttons: (name: string) => rowButtons(name).map(textContent),
      /** The claude.ai connectors switch: its checked state, and a press through its own click handler. */
      connectors() {
        const control = nodes(root).find((node) => node.properties.role === "switch")
        const handler = control?.properties.onClick
        if (typeof handler !== "function") throw new TypeError("Missing claude.ai connectors switch")
        return { checked: control?.properties["aria-checked"], press: () => handler({ currentTarget: control }) }
      },
      click(name: string, label: string) {
        const button = rowButtons(name).find((node) => textContent(node) === label)
        const handler = button?.properties.onClick
        if (typeof handler !== "function") throw new TypeError(`Missing ${label} on ${name}`)
        handler({ currentTarget: button })
      },
    }
  })
}
