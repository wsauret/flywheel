import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { FrontendEvent, FrontendMutation } from "../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeAuthStatusSnapshotResult } from "../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ProtocolDomainSnapshot } from "../../../src/protocol/protocol-module.js"
import type { NotificationActionView } from "../../../src/protocol/client/host/host-contract.js"
import type { ProjectNotificationEpisode, projectNotificationsDomain } from "../../../src/protocol/modules/project-notifications.js"
import { runtimeDispatch, runtimeQuery } from "../../../tests/helpers/runtime-dispatch.js"
import { createAuthNotificationCoordinator, notificationToast, type AuthNotificationCoordinatorDeps, type NotificationToast } from "./auth-notification-coordinator.js"

type NotificationSnapshot = ProtocolDomainSnapshot<typeof projectNotificationsDomain>

const authSnapshot = (position: number): RuntimeAuthStatusSnapshotResult => ({
  snapshotPosition: position,
  auth: {
    providers: [], warnings: [],
    authFilePath: "/profiles/profile/auth.json",
    profile: { id: "profile", displayName: "Default", source: "default", availableProfiles: [] },
    subscriptionSpendConsent: { kind: "available", profileId: "profile", usageGeneration: 1, authorityIncarnation: "authority", authorityRevision: 1, accounts: [{ accountCorrelationId: "account", providerId: "chatgpt", providerDisplayName: "ChatGPT Subscription", providerStatus: "ok", modes: [{ mode: "automatic", envelopeId: "paid", decision: "unreviewed", evidence: { kind: "automatic-billing", enablement: "enabled" } }] }] },
  },
})

/** The lanes of a scripted runtime. No lane is open until the test opens one. */
function laneSource() {
  const listeners = new Set<(lane: number) => void>()
  let opened = 0
  return {
    onLane(listener: (lane: number) => void): () => void {
      listeners.add(listener)
      if (opened !== 0) listener(opened)
      return () => { listeners.delete(listener) }
    },
    open(): void {
      opened += 1
      for (const listener of listeners) listener(opened)
    },
  }
}

/** A scripted runtime with one typed handler per request the coordinator makes. */
function scriptedConnection(handlers: {
  readonly onLane: (listener: (lane: number) => void) => () => void
  readonly subscribe: (listener: (event: FrontendEvent) => void) => () => void
  readonly authStatus: () => Promise<RuntimeAuthStatusSnapshotResult>
  readonly notifications: () => Promise<NotificationSnapshot>
  readonly dismiss?: (mutation: Extract<FrontendMutation, { type: "project_notifications.dismiss" }>) => void
}): AuthNotificationCoordinatorDeps["connection"] {
  const query = runtimeQuery({ authStatusSnapshot: handlers.authStatus, projectNotificationSnapshot: handlers.notifications })
  const dispatch = runtimeDispatch({ "project_notifications.dismiss": (mutation) => {
    handlers.dismiss?.(mutation)
    return Promise.resolve({ ok: true })
  } })
  return { onLane: handlers.onLane, subscribe: handlers.subscribe, query, dispatch }
}

function episode(id: string, action: ProjectNotificationEpisode["action"], createdAt = 1): ProjectNotificationEpisode {
  return { id, sourceId: `${id}-source`, title: `Notice ${id}`, message: "Something needs attention.", severity: "warning", action, createdAt, expiresAt: Number.MAX_SAFE_INTEGER }
}

function harness(
  initialAuth = authSnapshot(10),
  initialNotifications: NotificationSnapshot = { snapshotPosition: 20, notifications: [] },
  answer: (toast: NotificationToast) => Promise<boolean> = async () => true,
) {
  let listener: ((event: FrontendEvent) => void) | undefined
  const lanes = laneSource()
  let busy = true
  const mutations: unknown[] = []
  const opened: NotificationActionView["open"][] = []
  const toasts: NotificationToast[] = []
  const authSnapshots = [initialAuth]
  const notificationSnapshots: NotificationSnapshot[] = [initialNotifications]
  const coordinator = createAuthNotificationCoordinator({
    connection: scriptedConnection({
      onLane: lanes.onLane,
      subscribe: (next) => { listener = next; return () => { listener = undefined } },
      authStatus: async () => authSnapshots.shift()!,
      notifications: async () => notificationSnapshots.shift()!,
      dismiss: (mutation) => { mutations.push(mutation) },
    }),
    isForegroundSafe: () => !busy,
    presentNotification: (toast) => { toasts.push(toast); return answer(toast) },
    open: (target) => { opened.push(target) },
    onError: () => {},
  })
  const authChanges: Array<RuntimeAuthStatusSnapshotResult | undefined> = []
  const stopAuth = coordinator.onAuthChange((snapshot) => { authChanges.push(snapshot) })
  return { coordinator, stopAuth, openLane: lanes.open, emit: (event: FrontendEvent) => listener?.(event), mutations, authSnapshots, notificationSnapshots, authChanges, opened, toasts, setBusy: (value: boolean) => { busy = value } }
}

describe("VS Code auth and notification coordinator", () => {
  test("serializes a following patch behind an in-flight reseed", async () => {
    let listener: ((event: FrontendEvent) => void) | undefined
    const lanes = laneSource()
    let resolveAuth!: (snapshot: RuntimeAuthStatusSnapshotResult) => void
    const blockedAuth = new Promise<RuntimeAuthStatusSnapshotResult>((resolve) => { resolveAuth = resolve })
    let authReads = 0
    const coordinator = createAuthNotificationCoordinator({
      connection: scriptedConnection({
        onLane: lanes.onLane,
        subscribe: (next) => { listener = next; return () => { listener = undefined } },
        authStatus: async () => {
          authReads += 1
          return authReads === 1 ? await blockedAuth : authSnapshot(10)
        },
        notifications: async () => ({ snapshotPosition: 20, notifications: [] }),
      }),
      isForegroundSafe: () => false,
      presentNotification: async () => false,
      open: () => {}, onError: () => {},
    })
    const positions: Array<number | undefined> = []
    coordinator.onAuthChange((snapshot) => { positions.push(snapshot?.snapshotPosition) })

    lanes.open()
    listener?.({ type: "patch", patch: { cursor: { scope: "workspace", domain: "auth" }, prevPosition: 10, position: 11, payload: { kind: "auth.changed", auth: authSnapshot(11).auth } } })
    resolveAuth(authSnapshot(10))
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    await new Promise<void>((resolve) => { setImmediate(resolve) })

    assert.deepEqual(positions, [undefined, 10, 11])
    assert.equal(authReads, 1)
    coordinator.dispose()
  })

  test("opens the exact current targeted auth account and dismisses the episode", async () => {
    const complete = authSnapshot(10)
    const consent = complete.auth.subscriptionSpendConsent
    if (consent.kind !== "available") throw new Error("expected available consent fixture")
    const targeted = { ...complete, auth: { ...complete.auth, subscriptionSpendConsent: { ...consent, accounts: consent.accounts.map((account) => ({ ...account, modes: account.modes.map((mode) => ({ ...mode, decision: "accepted" as const })) })) } } }
    const run = harness(targeted)
    run.openLane()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    run.setBusy(false)
    run.emit({ type: "patch", patch: { cursor: { scope: "workspace", domain: "project_notifications" }, prevPosition: 20, position: 21, payload: { kind: "project_notifications.raised", episode: episode("episode", { kind: "open-auth", providerId: "chatgpt", accountCorrelationId: "account", envelopeId: "paid" }) } } })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    assert.deepEqual(run.opened, [{ type: "openSheet", sheet: "providers", focus: { kind: "review-paid-use", providerId: "chatgpt", accountCorrelationId: "account", envelopeId: "paid" } }])
    assert.deepEqual(run.mutations, [{ type: "project_notifications.dismiss", sourceId: "episode-source", episodeId: "episode" }])
    run.coordinator.dispose()
  })

  test("opens and dismisses only the provider notice when the targeted account is missing", async (t) => {
    const run = harness(authSnapshot(10), { snapshotPosition: 20, notifications: [
      episode("absent", { kind: "open-auth-provider", providerId: "google_api" }, 2),
      episode("stale", { kind: "open-auth", providerId: "chatgpt", accountCorrelationId: "replaced", envelopeId: "paid" }),
    ] })
    t.after(() => run.coordinator.dispose())
    run.setBusy(false)
    run.openLane()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    assert.deepEqual(run.toasts.map((toast) => toast.action), ["Open Authentication"])
    assert.deepEqual(run.opened, [{ type: "openSheet", sheet: "providers", focus: { kind: "focus-provider", providerId: "google_api" } }])
    assert.deepEqual(run.mutations, [{ type: "project_notifications.dismiss", sourceId: "absent-source", episodeId: "absent" }])
  })

  test("an unanswered notice holds back neither later events nor a later notice", async () => {
    const run = harness(authSnapshot(10), { snapshotPosition: 20, notifications: [episode("first", { kind: "open-settings" })] }, () => new Promise<boolean>(() => {}))
    run.setBusy(false)
    run.openLane()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    run.emit({ type: "patch", patch: { cursor: { scope: "workspace", domain: "project_notifications" }, prevPosition: 20, position: 21, payload: { kind: "project_notifications.raised", episode: episode("second", { kind: "open-usage" }) } } })
    run.emit({ type: "patch", patch: { cursor: { scope: "workspace", domain: "auth" }, prevPosition: 10, position: 11, payload: { kind: "auth.changed", auth: authSnapshot(11).auth } } })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    assert.deepEqual(run.toasts.map((toast) => toast.action), ["Open Settings", "Open Usage"])
    assert.equal(run.authChanges.at(-1)?.snapshotPosition, 11)
    run.coordinator.dispose()
  })

  test("presents every unresolved notice at once, oldest first", async () => {
    const run = harness(authSnapshot(10), { snapshotPosition: 20, notifications: [
      episode("newer", { kind: "open-auth" }, 4),
      { ...episode("resolved", { kind: "open-settings" }, 3), resolvedAt: 3 },
      episode("notice", undefined, 2),
      episode("older", { kind: "open-settings" }),
    ] }, async () => false)
    run.setBusy(false)
    run.openLane()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    assert.deepEqual(run.toasts.map((toast) => toast.action), ["Open Settings", undefined, "Open Authentication"])
    assert.deepEqual(run.opened, [])
    run.coordinator.dispose()
  })

  test("a toast says when the notice was raised and names the surface its button opens", () => {
    const raised = new Date(2026, 9, 6, 9, 5).getTime()
    assert.deepEqual(notificationToast(episode("auth", { kind: "open-auth" }, raised), raised), {
      text: "Notice auth: Something needs attention. Raised Oct 6, 09:05.",
      action: "Open Authentication",
    })
    assert.deepEqual(notificationToast(episode("notice", undefined, raised), raised), {
      text: "Notice notice: Something needs attention. Raised Oct 6, 09:05.",
    })
  })
})
