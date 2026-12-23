import { describe, expect, it } from "bun:test"
import { createEffect, createRoot } from "solid-js"
import type { AttachedRuntimeClient, FrontendEvent, RuntimeChatDefault, SessionCatalogError } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeUiSnapshot } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { RuntimeIdentity } from "../../../../../src/protocol/client/runtime/runtime-identity.js"
import { createSessionCatalog as createCatalog } from "../../../../../src/tui/hooks/state/create-session-catalog.js"

import { awaitSnapshot, catalogRow, deferred, fakeAppService, readyCatalogRow, snapshotResult } from "../../../../helpers/session-catalog.js"
import { fakeLanes, LANE_BREAK } from "../../../../helpers/fake-lanes.js"
import { runtimeQuery } from "../../../../helpers/runtime-dispatch.js"

function createSessionCatalog(deps: Omit<Parameters<typeof createCatalog>[0], "projectRoot"> & { projectRoot?: string }) {
  return createCatalog({ projectRoot: "/workspace", ...deps })
}

describe("createSessionCatalog (TUI protocol cache)", () => {
  it("seeds the executor state from the snapshot and follows each executor patch", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeAppService([])
      fake.setExecutor({ kind: "recovery_failed", cause: "some commands it started did not stop" })
      const catalog = createSessionCatalog({ appService: fake.service, projectRoot: "/workspace" })
      await awaitSnapshot()
      expect(catalog.executor()).toEqual({ kind: "recovery_failed", cause: "some commands it started did not stop" })
      fake.changeExecutor({ kind: "restarting", since: 3, cause: "stopped by signal SIGKILL" })
      expect(catalog.executor()).toEqual({ kind: "restarting", since: 3, cause: "stopped by signal SIGKILL" })
      fake.changeExecutor({ kind: "serving" })
      expect(catalog.executor()).toEqual({ kind: "serving" })
      dispose()
    })
  })

  it("seeds the account service's report from the snapshot and follows each service patch", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeAppService([])
      const catalog = createSessionCatalog({ appService: fake.service, projectRoot: "/workspace" })
      await awaitSnapshot()
      expect(catalog.service()).toEqual({ kind: "serving" })
      fake.changeService({ kind: "crash_loop", cause: "the hub stopped" })
      expect(catalog.service()).toEqual({ kind: "crash_loop", cause: "the hub stopped" })
      fake.changeService({ kind: "serving" })
      expect(catalog.service()).toEqual({ kind: "serving" })
      dispose()
    })
  })

  it("shows the attached service's identity before the catalog snapshot, then the identity each snapshot states", async () => {
    await createRoot(async (dispose) => {
      const snapshot = deferred<RuntimeUiSnapshot>()
      const fake = fakeAppService([])
      const query = runtimeQuery({ snapshot: () => snapshot.promise }, fake.service.query)
      const attachedIdentity = Promise.resolve<RuntimeIdentity | undefined>({ version: "0.0.10", buildId: "3029f1abdeadbeef" })
      const catalog = createSessionCatalog({ appService: { ...fake.service, query }, projectRoot: "/workspace", attachedIdentity })
      await awaitSnapshot()
      expect(catalog.runtimeIdentity()).toEqual({ version: "0.0.10", buildId: "3029f1abdeadbeef" })
      expect(catalog.catalogReady()).toBe(false)

      snapshot.resolve({ ...snapshotResult([], 0), runtimeVersion: "0.0.11", runtimeBuildId: "4ab0cdef01234567", projectShell: "PowerShell" })
      await awaitSnapshot()
      expect(catalog.catalogReady()).toBe(true)
      expect(catalog.runtimeIdentity()).toEqual({ version: "0.0.11", buildId: "4ab0cdef01234567" })
      expect(catalog.projectShell()).toBe("PowerShell")
      fake.reconnect()
      expect(catalog.projectShell()).toBeUndefined()
      await awaitSnapshot()
      expect(catalog.projectShell()).toBe("PowerShell")
      dispose()
    })
  })

  it("holds no runtime identity without an attach or a snapshot and follows the backend across reconnects", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeAppService([])
      const catalog = createSessionCatalog({ appService: fake.service, projectRoot: "/workspace" })
      expect(catalog.runtimeIdentity()).toBeUndefined()
      await awaitSnapshot()
      expect(catalog.runtimeIdentity()).toEqual({ version: "test", buildId: null })

      fake.setRuntimeIdentity({ runtimeVersion: "0.0.10", runtimeBuildId: "3029f1abdeadbeef" })
      fake.reconnect()
      await awaitSnapshot()
      expect(catalog.runtimeIdentity()).toEqual({ version: "0.0.10", buildId: "3029f1abdeadbeef" })
      dispose()
    })
  })

  it("releases catalog lookup only when the first complete snapshot is applied", async () => {
    await createRoot(async (dispose) => {
      const snapshot = deferred<RuntimeUiSnapshot>()
      const fake = fakeAppService([])
      const query = runtimeQuery({ snapshot: () => snapshot.promise }, fake.service.query)
      const catalog = createSessionCatalog({ appService: { ...fake.service, query }, projectRoot: "/workspace" })
      const observed: Array<{ ready: boolean; rows: readonly string[] }> = []
      createEffect(() => {
        observed.push({ ready: catalog.catalogReady(), rows: catalog.rows().map((row) => row.id) })
      })
      expect(catalog.catalogReady()).toBe(false)

      catalog.seed(catalogRow("seed", "Seeded"))
      fake.update(readyCatalogRow("patched", "Patched"))
      expect(catalog.catalogReady()).toBe(false)

      snapshot.resolve(snapshotResult([catalogRow("snapshot", "Snapshot")], 0))
      await awaitSnapshot()
      expect(catalog.catalogReady()).toBe(true)
      expect(observed.filter(({ ready }) => ready)).toEqual([{ ready: true, rows: ["snapshot"] }])

      fake.update(readyCatalogRow("snapshot", "Ready totals"))
      expect(catalog.catalogReady()).toBe(true)
      dispose()
    })
  })

  it("switches defaults atomically and keeps the resident choice until gap and reconnect snapshots land", async () => {
    await createRoot(async (dispose) => {
      const resident = { kind: "model", model: "openai/gpt-5", effort: "medium" as const } satisfies RuntimeChatDefault
      const canonical = { kind: "model", model: "anthropic/claude-sonnet-4", effort: "high" as const } satisfies RuntimeChatDefault
      const fake = fakeAppService([], [], resident)
      const catalog = createSessionCatalog({ appService: fake.service, projectRoot: "/workspace" })
      await awaitSnapshot()

      fake.skipThenChangeChatDefault(canonical)
      expect(catalog.chatDefault()).toEqual(resident)

      await awaitSnapshot()
      expect(catalog.chatDefault()).toEqual(canonical)

      const nextResident = { kind: "model", model: "openai/gpt-5.1", effort: "low" as const } satisfies RuntimeChatDefault
      const nextCanonical = { kind: "model", model: "anthropic/claude-opus-4", effort: "max" as const } satisfies RuntimeChatDefault
      const observed: RuntimeChatDefault[] = []
      createEffect(() => { observed.push(catalog.chatDefault()) })
      fake.changeChatDefault(nextResident)
      expect(observed).toEqual([canonical, nextResident])
      fake.setChatDefault(nextCanonical)
      fake.reconnect()
      expect(catalog.chatDefault()).toEqual(nextResident)

      await awaitSnapshot()
      expect(catalog.chatDefault()).toEqual(nextCanonical)
      dispose()
    })
  })

  it("reconciles row patches in place and keeps only known totals through loading updates", async () => {
    await createRoot(async (dispose) => {
      try {
        const fake = fakeAppService([{ ...catalogRow("chat-1", "First"), shortTitle: "F" }])
        const { row: read } = createSessionCatalog({ appService: fake.service })
        await awaitSnapshot()

        // Subscribers of an unchanged leaf must not re-run on an unrelated patch:
        // the streaming patch rate makes whole-row invalidation a render stall.
        let identityRuns = 0
        let titleRuns = 0
        createEffect(() => { void read("chat-1"); identityRuns += 1 })
        createEffect(() => { void read("chat-1")?.title; titleRuns += 1 })
        expect(identityRuns).toBe(1)
        expect(titleRuns).toBe(1)

        const before = read("chat-1")
        fake.update({ ...catalogRow("chat-1", "Renamed"), shortTitle: "F" })
        expect(read("chat-1")?.title).toBe("Renamed")
        // The row proxy keeps its identity, so row-existence subscribers stay quiet.
        expect(read("chat-1")).toBe(before)
        expect(identityRuns).toBe(1)
        expect(titleRuns).toBe(2)

        // A leaf update that changes nothing visible must not invalidate title readers.
        const diffStats = { added: 1, modified: 2, removed: 3 }
        fake.update(readyCatalogRow("chat-1", "Renamed", { shortTitle: "F", diffStats }))
        expect(read("chat-1")?.totalCost).toBe(1.25)
        expect(titleRuns).toBe(2)

        // A non-stat optional field omitted by the fresh row is deleted (stats are
        // sparse by contract and survive; shortTitle is not a stat).
        fake.update(catalogRow("chat-1", "Updated"))
        expect(read("chat-1")?.shortTitle).toBeUndefined()
        expect(read("chat-1")).toEqual(readyCatalogRow("chat-1", "Updated", { diffStats }))

        const marks: (true | undefined)[] = []
        createEffect(() => { marks.push(read("chat-1")?.totalsUpdating) })
        fake.update({ ...readyCatalogRow("chat-1", "Updated", { totalCost: 0.75 }), totalsUpdating: true })
        expect(read("chat-1")?.totalCost).toBe(1.25)
        fake.update(readyCatalogRow("chat-1", "Updated", { diffStats }))
        expect(marks).toEqual([undefined, true, undefined])

        fake.update(readyCatalogRow("chat-1", "First", {
          totalCost: 2.5, totalTokens: 900, durationMs: 12000, contextPercent: 20,
          diffStats: { added: 4, modified: 5, removed: 6 },
        }))
        expect(read("chat-1")?.totalCost).toBe(2.5)
        expect(read("chat-1")?.diffStats).toEqual({ added: 4, modified: 5, removed: 6 })

      } finally { dispose() }
    })
  })

  it("applies added rows and duplicate removals in order without losing known totals", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeAppService([catalogRow("chat-1", "First")])
      const { row: read, rows } = createSessionCatalog({ appService: fake.service })
      await awaitSnapshot()
      expect(read("chat-1")?.title).toBe("First")
      fake.add(catalogRow("chat-2", "Second"))
      expect(rows()).toHaveLength(2)
      expect(read("chat-2")?.title).toBe("Second")
      fake.update(readyCatalogRow("chat-2", "Second"))

      // Receiver robustness: a duplicate removal on one cursor must chain in
      // order (a no-op), never classify as a gap that rebuilds the whole
      // catalog from the stat-less metadata snapshot.
      fake.remove("chat-1")
      expect(read("chat-1")).toBeUndefined()
      expect(rows()).toHaveLength(1)
      fake.remove("chat-1")
      await awaitSnapshot()

      expect(fake.snapshotCalls()).toBe(1)
      expect(rows()).toHaveLength(1)
      expect(read("chat-1")).toBeUndefined()
      expect(read("chat-2")?.totalCost).toBe(1.25)
      expect(read("chat-2")?.totalTokens).toBe(500)
      dispose()
    })
  })

  it("replaces observed rows atomically on reconnect while retaining known totals", async () => {
    await createRoot(async (dispose) => {
      try {
        const second = { ...catalogRow("chat-2", "Second"), childSessionIds: ["child"] }
        const first = catalogRow("chat-1", "First")
        const fake = fakeAppService([second, first])
        const catalog = createSessionCatalog({ appService: fake.service })
        const observed: string[][] = []
        createEffect(() => {
          observed.push(catalog.rows().map((row) => row.id))
        })

        await awaitSnapshot()
        expect(catalog.rows()).toEqual([second, first])
        expect(observed.at(-1)).toEqual(["chat-2", "chat-1"])
        fake.update(readyCatalogRow("chat-2", "Stale local edit"))
        observed.length = 0

        const third = catalogRow("chat-3", "Third")
        fake.setSessions([catalogRow("chat-2", "Authoritative"), third])
        fake.reconnect()
        await awaitSnapshot()

        expect(catalog.rows()).toEqual([readyCatalogRow("chat-2", "Authoritative"), third])
        expect(observed).toEqual([["chat-2", "chat-3"]])
      } finally { dispose() }
    })
  })

  it("rebuilds from a snapshot when an ordered patch gap is detected", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeAppService([catalogRow("chat-1", "Original")])
      const { row: read } = createSessionCatalog({ appService: fake.service })
      await awaitSnapshot()

      fake.setSessions([catalogRow("chat-1", "Authoritative")])
      fake.skipThenUpdate(catalogRow("chat-1", "Skipped live patch"))
      await awaitSnapshot()

      expect(read("chat-1")?.title).toBe("Authoritative")
      dispose()
    })
  })

  it("discards a stale async snapshot that resolves after a newer rebuild", async () => {
    await createRoot(async (dispose) => {
      const requests: ReturnType<typeof deferred<RuntimeUiSnapshot>>[] = []
      let listener: (event: FrontendEvent) => void = () => {}
      const query = runtimeQuery({ snapshot: () => {
        const pending = deferred<RuntimeUiSnapshot>()
        requests.push(pending)
        return pending.promise
      } })
      const lanes = fakeLanes()
      const service = {
        query,
        subscribe: (next: (event: FrontendEvent) => void) => {
          listener = next
          return () => { listener = () => {} }
        },
        onLane: lanes.onLane,
      } satisfies Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
      const { row: read } = createSessionCatalog({ appService: service })
      await awaitSnapshot()

      lanes.end()
      listener?.(LANE_BREAK)
      lanes.open()
      await awaitSnapshot()
      requests[1]!.resolve(snapshotResult([catalogRow("chat-1", "New")], 20))
      await awaitSnapshot()
      requests[0]!.resolve(snapshotResult([catalogRow("chat-1", "Old")], 10))
      await awaitSnapshot()

      expect(read("chat-1")?.title).toBe("New")
      dispose()
    })
  })

  it("clears only the removed session's error and keeps the rest through patches until a snapshot", async () => {
    await createRoot(async (dispose) => {
      try {
        const brokenError: SessionCatalogError = { sessionId: "broken", scope: "metadata", reason: "bad fact" }
        const removedError = { ...brokenError, sessionId: "removed" }
        const fake = fakeAppService([catalogRow("chat-1", "First")], [brokenError, removedError])
        const catalog = createSessionCatalog({ appService: fake.service })
        await awaitSnapshot()
        expect(catalog.errors()).toEqual([brokenError, removedError])
        fake.remove("removed")
        expect(catalog.errors()).toEqual([brokenError])

        fake.add(catalogRow("broken", "Repaired"))
        fake.update(readyCatalogRow("broken", "Repaired"))
        expect(catalog.errors()).toEqual([brokenError])
        expect(catalog.row("broken")?.title).toBe("Repaired")

        fake.setSessions([readyCatalogRow("broken", "Repaired")])
        fake.setErrors([])
        fake.reconnect()
        await awaitSnapshot()
        expect(catalog.errors()).toEqual([])
      } finally { dispose() }
    })
  })

  it("defers the connected snapshot until after subscribing and unsubscribes on cleanup", async () => {
    const fake = fakeAppService([catalogRow("chat-1", "Deferred")])
    await createRoot(async (dispose) => {
      try {
        const catalog = createSessionCatalog({ appService: fake.service })
        expect(fake.isSubscribed()).toBe(true)
        expect(fake.snapshotCalls()).toBe(0)
        expect(catalog.rows()).toHaveLength(0)
        await awaitSnapshot()
        expect(fake.snapshotCalls()).toBe(1)
        expect(catalog.row("chat-1")?.title).toBe("Deferred")
      } finally {
        dispose()
      }
    })
    expect(fake.isSubscribed()).toBe(false)
  })
})
