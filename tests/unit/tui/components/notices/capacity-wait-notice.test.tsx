/** @jsxImportSource @opentui/solid */
import { describe, expect, it } from "bun:test"
import type { SessionNotice } from "../../../../../src/infra/substrate/events/session-notice.js"
import { capacityWaitNotice } from "../../../../../src/orchestration/session/control/capacity-wait.js"
import { testRender } from "../../../../helpers/tui-render.js"

const { CapacityWaitNotice } = await import("../../../../../src/tui/components/notices/capacity-wait-notice.js")
const { ThemeProvider } = await import("../../../../../src/tui/context/theme.js")

// This year, because the notice names the year of any other one.
const year = new Date().getFullYear()
const now = new Date(year, 9, 28, 23, 0).getTime()
const atMs = new Date(year, 9, 29, 2, 0).getTime()

async function rendered(notices: readonly SessionNotice[], width: number, own = true): Promise<string> {
  const result = await testRender(() => <ThemeProvider mode="light"><box width={width}><CapacityWaitNotice notices={notices} own={own} width={width} /></box></ThemeProvider>, { width, height: 8 })
  try {
    await result.renderOnce()
    return result.captureCharFrame().split(/\s+/).join(" ").trim()
  } finally { result.renderer.destroy() }
}

describe("CapacityWaitNotice", () => {
  it.each([110, 80, 60])("states the wait, its model, its reason, and when the session tries again whole at %i columns", async (width) => {
    const wait = capacityWaitNotice({ sessionId: "chat-1", agentName: "Chat", own: true, atMs, now, unserved: { model: "claude-opus-5.5", reason: "spent" } })
    expect(await rendered([wait], width)).toBe("Waiting for model capacity. claude-opus-5.5: its usage limit is spent. This session tries again at Oct 29, 02:00.")
  })

  it.each([110, 80, 60])("adds the HTTP status and the text with which a provider refused, whole at %i columns", async (width) => {
    const wait = capacityWaitNotice({ sessionId: "chat-1", agentName: "Chat", own: true, atMs, now, unserved: { model: "mock-model", reason: "unavailable", answer: "Mock: HTTP 500, The gateway cannot parse the tool schema." } })
    expect(await rendered([wait], width)).toBe("Waiting for model capacity. mock-model: its providers cannot serve it. Mock: HTTP 500, The gateway cannot parse the tool schema. This session tries again at Oct 29, 02:00.")
  })

  it("explains how to expand the Fast routes while waiting", async () => {
    const wait = capacityWaitNotice({ sessionId: "chat-1", agentName: "Chat", own: true, atMs, now, unserved: { model: "mock-model", reason: "spent", speed: "fast" } })
    expect(await rendered([wait], 60)).toContain("Fast limits the providers. Turn Fast off to allow other providers.")
  })

  it("names a subagent or a workflow agent, and gives the clock alone for a time today", async () => {
    const soon = new Date()
    soon.setHours(23, 59, 30, 0)
    const wait = capacityWaitNotice({ sessionId: "child", agentName: "explorer", own: false, atMs: soon.getTime(), now: Date.now(), unserved: { model: "gpt-6.3-astra", reason: "spent" } })
    expect(await rendered([wait], 110, false)).toBe("Waiting for model capacity. gpt-6.3-astra: its usage limit is spent. explorer tries again at 23:59.")
  })

  it("states the wait beside another notice, and without a model when none is known", async () => {
    const fault: SessionNotice = { id: "fault", scope: "fault", presentation: "provider.status_alert", severity: "error", title: "Provider status", message: "down", startedAt: now, updatedAt: now }
    const wait = capacityWaitNotice({ sessionId: "chat-1", agentName: "Chat", own: true, atMs, now })
    expect(await rendered([fault, wait], 80)).toBe("Waiting for model capacity. No provider can run the model now. This session tries again at Oct 29, 02:00.")
    expect(await rendered([fault], 80)).toBe("")
  })
})
