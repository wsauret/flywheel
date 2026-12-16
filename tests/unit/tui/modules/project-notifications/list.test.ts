import { describe, expect, it, mock } from "bun:test"
import { Schema } from "effect"
import { createRoot, createSignal } from "solid-js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import { projectNotificationsDomain, type ProjectNotificationEpisode } from "../../../../../src/protocol/modules/project-notifications.js"
import { createModalScrollController } from "../../../../../src/tui/components/modal/scroll/modal-scroll-controller.js"
import { projectNotificationsTui } from "../../../../../src/tui/modules/project-notifications/index.js"
import { notificationCursor, resetNotificationCursor } from "../../../../../src/tui/modules/project-notifications/list.js"
import type { TuiSurfaceHost } from "../../../../../src/tui/tui-module.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import { runtimeDispatch } from "../../../../helpers/runtime-dispatch.js"

const [surface] = projectNotificationsTui.surfaces

const episode = (id: string, action: ProjectNotificationEpisode["action"] = { kind: "open-auth" }): ProjectNotificationEpisode => ({
  id,
  sourceId: `source-${id}`,
  title: `Title ${id}`,
  message: `Message ${id}`,
  severity: "warning",
  action,
  createdAt: 10,
  expiresAt: Number.MAX_SAFE_INTEGER,
})

/** The host the slot host lends the surface: a reader over one signal of rows and the kernel destinations. */
function createHost(initial: readonly ProjectNotificationEpisode[]) {
  resetNotificationCursor()
  const [rows, setRows] = createSignal<readonly ProjectNotificationEpisode[]>(initial)
  const dispatch = mock(async (_command: FrontendMutation) => ({ ok: true as const }))
  const openSettings = mock(async () => {})
  const openSurface = mock(() => {})
  const close = mock(() => {})
  const host = createRoot(() => ({
    read: moduleDomainReader((domain) => (domain.domain === "project_notifications" ? rows() : undefined)),
    client: { dispatch: runtimeDispatch({ "project_notifications.dismiss": dispatch }) },
    navigate: { openSettings, openSurface, navigateSession: () => {} },
    showToast: () => {},
    scroll: createModalScrollController(),
    close,
  } satisfies TuiSurfaceHost))
  const press = (name: string): boolean => surface.onKey(({ name }), host)
  return { host, press, dispatch, openSettings, openSurface, close, setRows }
}

describe("the notifications surface", () => {
  it("keeps actions on the selected episode across prepends and stops opening it after removal", () => {
    const { action: _action, ...actionless } = episode("one")
    const initial = [actionless, episode("two", { kind: "open-usage" })]
    const { host, press, setRows, dispatch, openSurface, openSettings, close } = createHost(initial)
    expect(press("down")).toBe(true)
    expect(notificationCursor(host.read)).toBe(1)
    const raised = projectNotificationsDomain.view.patch({ kind: "project_notifications.raised", episode: episode("new") }, initial)
    if (raised === null) throw new Error("A raised episode must produce a notification view")
    setRows(raised)
    expect(notificationCursor(host.read)).toBe(2)
    expect(press("return")).toBe(true)
    expect(openSurface).toHaveBeenCalledWith("usage")
    expect(openSurface).toHaveBeenCalledTimes(1)
    expect(dispatch).not.toHaveBeenCalled()
    expect(press("d")).toBe(true)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({ type: "project_notifications.dismiss", sourceId: "source-two", episodeId: "two" })
    setRows([actionless])
    expect(notificationCursor(host.read)).toBe(0)
    expect(press("return")).toBe(true)
    expect(openSurface).toHaveBeenCalledTimes(1)
    expect(openSettings).not.toHaveBeenCalled()
    expect(press("escape")).toBe(false)
    expect(close).not.toHaveBeenCalled()
    setRows([])
    expect(notificationCursor(host.read)).toBe(0)
    expect(press("d")).toBe(true)
    expect(press("return")).toBe(true)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(openSurface).toHaveBeenCalledTimes(1)
    expect(openSettings).not.toHaveBeenCalled()
  })

  it("routes a targeted review to the exact Auth account", () => {
    const action = { kind: "open-auth", providerId: "chatgpt", accountCorrelationId: "account-1", envelopeId: "envelope-1" } as const
    const { press, openSettings } = createHost([episode("spend", action)])
    press("return")
    expect(openSettings).toHaveBeenCalledWith({ kind: "auth-account", providerId: "chatgpt", accountCorrelationId: "account-1", envelopeId: "envelope-1" })
  })

  it("routes a provider-only auth action to the provider", () => {
    const { press, openSettings } = createHost([episode("provider", { kind: "open-auth-provider", providerId: "chatgpt" })])
    press("return")
    expect(openSettings).toHaveBeenCalledWith({ kind: "auth-provider", providerId: "chatgpt" })
  })

  it("rejects fields outside the closed provider-only protocol action", () => {
    const decode = Schema.decodeUnknownSync(projectNotificationsDomain.snapshot.result, { onExcessProperty: "error" })
    const action = { kind: "open-auth-provider", providerId: "chatgpt" } as const
    const snapshot = { snapshotPosition: 1, notifications: [episode("provider", action)] }
    expect(decode(snapshot)).toEqual(snapshot)
    for (const field of ["credentials", "accountSubject", "path", "command"]) {
      const extra = { ...action, [field]: "forbidden" }
      expect(() => decode({ ...snapshot, notifications: [episode("provider", extra)] })).toThrow(field)
    }
  })
})
