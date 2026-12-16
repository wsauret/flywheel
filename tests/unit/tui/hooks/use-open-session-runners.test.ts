import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { TabInfo } from "../../../../src/tui/hooks/create-tabs.js"
import { createFocusedSessionReadiness, useOpenSessionRunners } from "../../../../src/tui/hooks/use-open-session-runners.js"
import type { FrontendMutation } from "../../../../src/protocol/runtime/app-service-types.js"
import { createOpenSessionKeeper } from "../../../../src/protocol/client/session/open-session-keeper.js"
import { fakeLanes } from "../../../helpers/fake-lanes.js"
import { recordedDispatch, runtimeDispatch } from "../../../helpers/runtime-dispatch.js"

function sessionTab(id: string): TabInfo {
  return { kind: "session", id, title: id, isForeground: false, isBusy: false }
}

const pendingTab: TabInfo = { kind: "pending", id: "p", title: "Opening", isForeground: false, isBusy: false }

describe("useOpenSessionRunners", () => {
  it("waits for shell readiness, prioritizes the visible chat across reattach and tab switches, and releases closed chats", async () => {
    const calls: string[] = []
    const lanes = fakeLanes()
    const [ready, setReady] = createSignal(false)
    const [viewReady, setViewReady] = createSignal(false)
    const client = {
        dispatch: recordedDispatch((mutation: FrontendMutation) => {
          if ("sessionId" in mutation) calls.push(`${mutation.type}:${mutation.sessionId}`)
        }, runtimeDispatch({
          "session.activate": async () => ({ ok: true }),
          "session.release": async () => ({ ok: true }),
        })),
        subscribe: () => () => {},
        onLane: lanes.onLane,
    }
    const [tabs, setTabs] = createSignal<readonly TabInfo[]>([
      sessionTab("chat-1"), { ...sessionTab("chat-2"), isForeground: true }, sessionTab("chat-3"), pendingTab,
    ])
    const stop = createRoot((dispose) => {
      const keeper = createOpenSessionKeeper({ client, focusReady: createFocusedSessionReadiness(viewReady) })
      useOpenSessionRunners({ tabs, ready, keeper })
      return dispose
    })
    try {
      expect(calls).toEqual([])
      setReady(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(calls).toEqual(["session.activate:chat-2"])
      calls.length = 0
      lanes.open()
      expect(calls).toEqual(["session.activate:chat-2"])
      setTabs([sessionTab("chat-1"), sessionTab("chat-2"), { ...sessionTab("chat-3"), isForeground: true }])
      expect(calls).toEqual(["session.activate:chat-2", "session.activate:chat-3"])
      setTabs([...tabs()])
      expect(calls).toEqual(["session.activate:chat-2", "session.activate:chat-3"])
      setViewReady(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(calls).toEqual(["session.activate:chat-2", "session.activate:chat-3", "session.activate:chat-1"])
      calls.length = 0
      setTabs([sessionTab("chat-1"), sessionTab("chat-2"), { ...sessionTab("chat-4"), isForeground: true }])
      expect(calls).toEqual(["session.release:chat-3", "session.activate:chat-4"])
    } finally {
      setViewReady(true)
      stop()
      expect(lanes.listeners).toBe(0)
    }
  })
})
