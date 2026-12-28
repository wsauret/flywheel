/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { createSignal } from "solid-js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import type { ProjectNotificationEpisode } from "../../../../../src/protocol/modules/project-notifications.js"
import { createModalScrollController } from "../../../../../src/tui/components/modal/scroll/modal-scroll-controller.js"
import { projectNotificationsTui } from "../../../../../src/tui/modules/project-notifications/index.js"
import { notificationCursor, resetNotificationCursor, selectNotificationRow } from "../../../../../src/tui/modules/project-notifications/list.js"

const [{ testRender }, { createComponent }, { ThemeProvider }, { NotificationsModal }] = await Promise.all([
  import("../../../../helpers/tui-render.js"),
  import("solid-js/web"),
  import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modules/project-notifications/modal.js"),
])

const theme = resolveTheme(flywheelTheme, "dark")
const [surface] = projectNotificationsTui.surfaces
const row: ProjectNotificationEpisode = {
  id: "episode-1",
  sourceId: "provider:anthropic",
  title: "Authentication required",
  message: "Reconnect Anthropic to continue.",
  severity: "alert",
  action: { kind: "open-auth" },
  createdAt: 10,
  expiresAt: Number.MAX_SAFE_INTEGER,
}

async function frame(notifications: readonly ProjectNotificationEpisode[] | undefined, cursor = 0, width = 100) {
  const read = moduleDomainReader((domain) => (domain.domain === "project_notifications" ? notifications : undefined))
  resetNotificationCursor()
  notificationCursor(read)
  selectNotificationRow(cursor)
  const result = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() {
      return createComponent(NotificationsModal, {
        sessionId: "chat-1",
        read,
        client: { dispatch: async () => { throw new Error("no mutation is sent") } },
        navigate: { openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} },
        showToast: () => {},
        scroll: createModalScrollController(),
        width: surface.width,
        controls: surface.controls,
        onClose: () => {},
      })
    },
  }), { width, height: 30 })
  try {
    await result.renderOnce()
    const spans = result.captureSpans().lines.flatMap(line => line.spans)
    return { text: result.captureCharFrame(), color: (title: string) => spans.find(span => span.text.includes(title))?.fg }
  } finally {
    result.renderer.destroy()
  }
}

describe("NotificationsModal", () => {
  it("holds the first visible card and its offset through a variable-height prepend, then reveals explicit selection", async () => {
    resetNotificationCursor()
    const [notifications, setNotifications] = createSignal(Array.from({ length: 15 }, (_, index) => ({ ...row, id: `notice-${index}`, title: `Notice ${index}` })))
    const read = moduleDomainReader((domain) => domain.domain === "project_notifications" ? notifications() : undefined)
    const rendered = await testRender(() => <ThemeProvider mode="dark"><NotificationsModal
      sessionId="chat-1" read={read} client={{ dispatch: async () => { throw new Error("no action") } }}
      navigate={{ openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} }}
      showToast={() => {}} scroll={createModalScrollController()} width={surface.width} controls={surface.controls} onClose={() => {}} />
    </ThemeProvider>, { width: 80, height: 24 })
    const visible = () => rendered.captureCharFrame().split("\n").flatMap((text, y) => /Notice \d/.test(text) ? [{ text, y }] : [])[0]
    try {
      await rendered.flush()
      for (let index = 0; index < 10; index++) { await rendered.mockMouse.scroll(10, 10, "down"); await rendered.flush() }
      const anchor = visible()
      expect(anchor).toBeDefined()
      expect(rendered.captureCharFrame()).not.toContain("Notice 0 ")
      setNotifications((held) => [{ ...row, id: "new-notice", message: "New long message ".repeat(30) }, ...held.map((episode) => ({ ...episode }))])
      await rendered.flush()
      expect(visible()).toEqual(anchor)
      expect(notificationCursor(read)).toBe(1)
      selectNotificationRow(1)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("Notice 0")
    } finally { rendered.renderer.destroy() }
  })
  it("renders curated content and separate primary and dismiss actions", async () => {
    const createdAt = new Date(new Date().getFullYear(), 8, 6, 17, 21).getTime()
    const { text: rendered, color } = await frame([{ ...row, createdAt }])
    expect(rendered).toContain("Sep 6, 17:21")
    expect(rendered).toContain("Notifications")
    expect(rendered).not.toContain("ALERT")
    expect(color(row.title)?.equals(theme.error)).toBe(true)
    expect(rendered).toContain("Authentication required")
    expect(rendered).toContain("Reconnect Anthropic to continue.")
    expect(rendered).toContain("Open Authentication")
    expect(rendered).toContain("Dismiss")
    const { action: _action, ...actionless } = row
    const { text: notice, color: warningColor } = await frame([{ ...actionless, severity: "warning" }])
    expect(notice).not.toContain("WARNING")
    expect(warningColor(row.title)?.equals(theme.warning)).toBe(true)
    expect(notice).toContain("Reconnect Anthropic to continue.")
    expect(notice).toContain("Dismiss")
    expect(notice).not.toContain("Open Authentication")
  })

  it("keeps wrapped cards and following actions inside the list", async () => {
    const { text: rendered } = await frame([
      { ...row, message: "This warning has enough curated detail to wrap across several terminal lines without hiding the action that follows it. The full message remains readable even when another notification follows and the lower card is selected." },
      { ...row, id: "episode-2", sourceId: "provider:chatgpt", title: "Second notification", message: "Reconnect ChatGPT to continue.", action: { kind: "open-auth-provider", providerId: "chatgpt" } },
    ], 1)
    const lines = rendered.split("\n")
    const firstAction = lines.findIndex((line) => line.includes("Open Authentication"))
    const secondTitle = lines.findIndex((line) => line.includes("Second notification"))
    const secondAction = lines.findIndex((line, index) => index > firstAction && line.includes("Open Authentication"))
    const footer = lines.findIndex((line) => line.includes("enter open"))
    expect(firstAction).toBeGreaterThanOrEqual(0)
    expect(secondTitle).toBeGreaterThan(firstAction)
    expect(secondAction).toBeGreaterThan(secondTitle)
    expect(footer).toBeGreaterThan(secondAction)
    expect(footer - secondAction).toBeLessThanOrEqual(3)
  })

  it("hides dismissed and expired episodes", async () => {
    const { text: loading } = await frame(undefined)
    expect(loading).toContain("Loading notifications...")
    expect(loading).not.toContain("No notifications")
    const { text: rendered } = await frame([{ ...row, dismissedAt: 20 }, { ...row, id: "episode-2", expiresAt: 1 }])
    expect(rendered).toContain("No notifications")
  })

  it("labels retained recovered notifications as resolved", async () => {
    const { text: rendered, color } = await frame([{ ...row, resolvedAt: 20 }], 0, 44)
    expect(rendered).toMatch(/Authentication required[\s\S]*Resolved/)
    expect(color(row.title)?.equals(theme.textMuted)).toBe(true)
    expect(rendered).not.toContain("ALERT")
    expect(rendered).toContain("Open Authentication")
    expect(rendered).toContain("Dismiss")
  })
})
