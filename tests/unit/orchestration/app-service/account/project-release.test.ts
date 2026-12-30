import { describe, expect, spyOn, test } from "bun:test"
import { realpathSync } from "node:fs"

import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createProjectRuntime } from "../../../../../src/orchestration/app-service/account/projects/project-runtime.js"
import { createAccountService } from "../../../../../src/orchestration/app-service/account/account-service.js"
import { claimProjectServing, laneHoldsProject, projectServingPids } from "../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { accountAt, projectAt, temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"

const deferred = <T>() => Promise.withResolvers<T>()
const directory = temporaryDirectories()

describe("AccountService", () => {
  test("a release outlives its service, refuses redials and saved work, and ends only at a successful explicit open", async () => {
    const account = accountAt(directory("fw-release-"))
    const root = realpathSync(directory("fw-released-"))
    let claims = 0
    const start = (lane: "installed" | "dev") => {
      const registry = createAccountProjectRegistry({ ...account, lane })
      const service = createAccountService({
        selectDirectories: registry.directories,
        isAt: registry.isAt,
        releases: registry.projectReleases(lane),
        laneHeld: (id, includeRecovery) => laneHoldsProject(registry.folders(id).stateDir, lane, includeRecovery),
        claimProject: async (id) => {
          claims++
          const directories = registry.directories(id)
          return { directories, claim: await claimProjectServing(directories, lane) }
        },
        openProject: async () => ({ dispose: async () => {} }),
        recordTrustedAttach: registry.register,
        closeSharedResources: registry.dispose,
      })
      service.openAdmission()
      return { service, registry }
    }
    const first = start("installed")
    const id = first.registry.open(root).id
    try {
      await first.service.open(id, "explicit open")
      expect(await first.service.release(id, "request")).toBe("released")
      expect(projectServingPids(first.registry.folders(id).stateDir, "installed")).toEqual([])
      expect(first.registry.read(id)?.projectRoot).toBe(root)
    } finally {
      await first.service.dispose()
    }
    const { service, registry } = start("installed")
    const other = start("dev")
    try {
      expect(await service.release(id, "status")).toBe("released")
      expect(await other.service.release(id, "status")).toBe("closed")
      registry.forget(id)
      await other.service.open(id, "explicit open")
      await expect(service.open(id, "explicit open")).rejects.toThrow("open in the dev lane")
      expect(registry.read(id)).toBeUndefined()
      expect(await other.service.release(id, "request")).toBe("released")
      for (const requester of ["saved work", "session return", "device wake", "client attach", "browser", "module task", "storage reclaim"] as const) {
        await expect(service.open(id, requester)).rejects.toMatchObject({ refusal: { kind: "project-released" } })
      }
      expect(claims).toBe(3)
      const reopening = service.open(id, "explicit open")
      // Executor readiness can ask to continue before the transports are ready.
      const wake = service.open(id, "saved work")
      await expect(service.open(id, "client attach")).rejects.toMatchObject({ refusal: { kind: "project-released" } })
      expect(await wake).toBe(await reopening)
      expect(registry.read(id)?.projectRoot).toBe(root)
      expect(claims).toBe(4)
      expect(await other.service.release(id, "status")).toBe("released")
      expect(await service.release(id, "status")).toBe("open")
      await service.close(id)
      registry.forget(id)
      const recovered = await service.open(id, "saved work")
      expect(await service.open(id, "client attach")).toBe(recovered)
      expect(registry.read(id)).toBeUndefined()
      expect(await service.open(id, "explicit open")).toBe(recovered)
      expect(registry.read(id)?.projectRoot).toBe(root)
      // Idle close can finish while the phone is showing its confirmation.
      await service.close(id, "idle")
      expect(await service.release(id, "request")).toBe("released")
      await expect(service.open(id, "device wake")).rejects.toMatchObject({ refusal: { kind: "project-released" } })
    } finally {
      await other.service.dispose()
      await service.dispose()
    }
  })

  test("stop tracking an asleep project removes only this listing and blocks saved work until an explicit open", async () => {
    const account = accountAt(directory("fw-untrack-"))
    const registry = createAccountProjectRegistry(account)
    const id = registry.open(directory("fw-untrack-asleep-")).id
    registry.register(id)
    const other = createAccountProjectRegistry({ ...account, lane: "dev" })
    other.register(id)
    const forgotten: string[] = []
    let opens = 0
    const service = createAccountService({
      selectDirectories: registry.directories, isAt: registry.isAt, recordTrustedAttach: registry.register,
      releases: registry.projectReleases("installed"), forgotten: (project) => { forgotten.push(project) },
      openProject: async () => { opens++; return { async dispose() {} } },
      closeSharedResources: registry.dispose,
    })
    service.openAdmission()
    try {
      expect(await service.release(id, "stopTracking")).toBe("untracked")
      await expect(service.open(id, "saved work")).rejects.toMatchObject({ refusal: { kind: "project-released" } })
      expect(await service.release(id, "status")).toBe("released")
      expect(forgotten).toEqual([id])
      registry.recordUse(id)
      expect(registry.read(id)).toBeUndefined()
      other.reload([id])
      expect(other.read(id)?.id).toBe(id)
      expect(opens).toBe(0)
      await service.open(id, "explicit open")
      expect(registry.read(id)?.id).toBe(id)
      expect(await service.release(id, "request")).toBe("released")
      expect(await service.release(id, "stopTracking")).toBe("untracked")
      expect(await service.release(id, "cancel")).toBe("released")
      expect(registry.read(id)).toBeUndefined()
      expect(opens).toBe(1)
    } finally {
      await other.dispose()
      await service.dispose()
    }
  })

  test.each(["open", "released"])("stop tracking reports a failed listing change until a retry removes the %s project", async (state) => {
    const registry = createAccountProjectRegistry(accountAt(directory("fw-untrack-")))
    const id = registry.open(directory("fw-untrack-listed-")).id
    const releases = registry.projectReleases("installed")
    const service = createAccountService({
      selectDirectories: registry.directories, isAt: registry.isAt, recordTrustedAttach: registry.register,
      releases, openProject: async () => ({ async dispose() {} }),
      closeSharedResources: registry.dispose,
    })
    service.openAdmission()
    try {
      await service.open(id, "explicit open")
      if (state === "released") await service.release(id, "request")
      if (!releases.removals) throw new Error("Expected the registry's own lane")
      using forget = spyOn(releases.removals, "forget").mockImplementationOnce(() => { throw new Error("rename failed") })
      await expect(service.release(id, "stopTracking")).rejects.toThrow("rename failed")
      await expect(service.release(id, "status")).rejects.toThrow("rename failed")
      expect(forget).toHaveBeenCalledTimes(1)
      expect(registry.read(id)?.id).toBe(id)
      expect(await service.release(id, "stopTracking")).toBe("untracked")
      expect(await service.release(id, "status")).toBe("released")
      expect(registry.read(id)).toBeUndefined()
    } finally {
      await service.dispose()
    }
  })

  test.each(["retry", "restart"])("stop tracking cancels while busy and keeps the listing until a failed close succeeds on %s", async (recovery) => {
    const account = accountAt(directory("fw-untrack-"))
    const registry = createAccountProjectRegistry(account)
    const id = registry.open(directory("fw-untrack-live-")).id
    let busy = true
    let closes = 0
    const service = createAccountService({
      selectDirectories: registry.directories, isAt: registry.isAt, recordTrustedAttach: registry.register,
      releases: registry.projectReleases("installed"),
      reserveIdle: async () => busy ? undefined : () => {},
      openProject: async () => ({ async dispose() { if (++closes === 1 && !busy) throw new Error("flush failed") } }),
      closeSharedResources: registry.dispose,
    })
    service.openAdmission()
    try {
      await service.open(id, "explicit open")
      expect(await service.release(id, "stopTracking")).toBe("waiting")
      expect(service.removalPending(id)).toBe(true)
      expect(await service.release(id, "cancel")).toBe("open")
      expect(service.removalPending(id)).toBe(false)
      expect(registry.read(id)?.id).toBe(id)
      expect(closes).toBe(0)
      busy = false
      await expect(service.release(id, "stopTracking")).rejects.toThrow("flush failed")
      expect(registry.read(id)?.id).toBe(id)
      if (recovery === "retry") {
        expect(await service.release(id, "stopTracking")).toBe("untracked")
        expect(registry.read(id)).toBeUndefined()
        await expect(service.open(id, "device wake")).rejects.toMatchObject({ refusal: { kind: "project-released" } })
      }
    } finally {
      await service.dispose()
    }
    expect(closes).toBe(2)
    if (recovery === "retry") return

    const next = createAccountProjectRegistry(account)
    const removed = deferred<void>()
    const after = createAccountService({
      selectDirectories: next.directories, isAt: next.isAt, recordTrustedAttach: next.register,
      releases: next.projectReleases("installed"), releasePollMs: 1,
      forgotten: () => { removed.resolve() },
      openProject: async () => { throw new Error("A committed removal must not wake the project") },
      closeSharedResources: next.dispose,
    })
    after.openAdmission()
    try {
      await removed.promise
      expect(next.read(id)).toBeUndefined()
      expect(after.state(id)).toBeUndefined()
      expect(await after.release(id, "status")).toBe("released")
    } finally {
      await after.dispose()
    }
  })

  test("release waits for work, can be cancelled, then closes automatically despite client and reconnect holds", async () => {
    let busy = true
    const ended = deferred<void>()
    const id = projectAt("/held")
    const service = createAccountService({
      selectDirectories: testDirectories, isAt: () => true, recordTrustedAttach() {},
      releasePollMs: 1,
      reserveIdle: async () => busy ? undefined : () => {},
      openProject: async () => createProjectRuntime({
        projectRoot: id, idleGraceMs: 0, blockers: async () => [], onIdle: async () => {},
        closeEndpoint: async () => {}, closeTransports: async () => {}, runShutdownBarrier: async () => {},
      }),
    })
    service.openAdmission()
    try {
      const runtime = await service.open(id)
      runtime.holdClient(ended.resolve)
      runtime.holdIfOpen()
      expect(await service.release(id, "request")).toBe("waiting")
      expect(await service.release(id, "cancel")).toBe("open")
      expect(await service.open(id, "device wake")).toBe(runtime)
      expect(await service.release(id, "request")).toBe("waiting")
      busy = false
      await ended.promise
      expect(await service.release(id, "status")).toBe("released")
      expect(await service.release(id, "cancel")).toBe("released")
    } finally {
      await service.dispose()
    }
  })

  test.each([[1, "request"], [12, "request"], [1, "stopTracking"], [12, "stopTracking"]] as const)("among %d open projects a waiting %s polls only its runtime without durable reads", async (projects, action) => {
    const registry = createAccountProjectRegistry(accountAt(directory("fw-release-poll-")))
    const releases = countStateRequests(registry.projectReleases("installed"))
    const checked: string[] = []
    const polled = deferred<void>()
    const service = createAccountService({
      selectDirectories: registry.directories, isAt: registry.isAt, recordTrustedAttach: registry.register,
      releases: releases.reader, releasePollMs: 1,
      openProject: async (id) => ({ id, async dispose() {} }),
      reserveIdle: async (runtime) => {
        checked.push(runtime.id)
        if (checked.length === 3) polled.resolve()
        return undefined
      },
      closeSharedResources: registry.dispose,
    })
    service.openAdmission()
    try {
      const id = registry.open(directory("fw-release-target-")).id
      await service.open(id)
      for (let i = 1; i < projects; i++) await service.open(registry.open(directory("fw-release-sibling-")).id)
      // The registry exposes its SQLite store through the narrower profile writer interface.
      const { writer } = registry.profileStore
      if (!("readInFlight" in writer) || typeof writer.readInFlight !== "function") throw new Error("Expected a SQLite store")
      using reads = spyOn(writer, "readInFlight")
      expect(await service.release(id, action)).toBe("waiting")
      expect(reads).toHaveBeenCalledTimes(1)
      reads.mockClear()
      releases.take()
      checked.length = 0
      await polled.promise
      expect(checked).toEqual([id, id, id])
      expect(releases.take().map(({ method, args }) => [method, ...args])).toEqual([
        ["read", id, false], ["read", id, false], ["read", id, false],
      ])
      expect(reads).not.toHaveBeenCalled()
    } finally {
      await service.dispose()
    }
  })

  test.each(["request", "stopTracking"] as const)("%s during opening survives a restart and waits through recovery", async (action) => {
    const account = accountAt(directory("fw-release-recovery-"))
    const first = createAccountProjectRegistry(account)
    const id = first.open(directory("fw-release-open-")).id
    const opening = deferred<void>()
    const before = createAccountService({
      selectDirectories: first.directories, isAt: first.isAt, recordTrustedAttach: first.register,
      releases: first.projectReleases("installed"),
      openProject: async () => { await opening.promise; return { async dispose() {} } },
      reserveIdle: async () => undefined,
      closeSharedResources: first.dispose,
    })
    before.openAdmission()
    const opened = before.open(id, "explicit open")
    try {
      expect(await before.release(id, action)).toBe("waiting")
    } finally {
      opening.resolve()
      await opened
      await before.dispose()
    }
    const next = createAccountProjectRegistry(account)
    const recovery = deferred<void>()
    const checked = deferred<void>()
    const disposed = deferred<void>()
    const predecessor = await claimProjectServing(next.directories(id), "installed")
    const polled = deferred<void>()
    let exited = false
    const after = createAccountService({
      laneHeld: (_, includeRecovery) => {
        if (exited) polled.resolve()
        return laneHoldsProject(next.folders(id).stateDir, "installed", includeRecovery)
      },
      claimProject: async () => ({ directories: next.directories(id), claim: await claimProjectServing(next.directories(id), "installed") }),
      selectDirectories: next.directories, isAt: next.isAt, recordTrustedAttach: next.register,
      releases: next.projectReleases("installed"), releasePollMs: 1,
      openProject: async () => ({ async dispose() { disposed.resolve() } }),
      reserveIdle: async () => { checked.resolve(); await recovery.promise; return () => {} },
      closeSharedResources: next.dispose,
    })
    after.openAdmission()
    try {
      try {
        expect(await after.release(id, "request")).toBe("waiting")
      } finally {
        predecessor.leave({})
        predecessor.release()
        exited = true
      }
      await polled.promise
      expect(await after.release(id, "request")).toBe("waiting")
      expect(await after.release(id, "status")).toBe("waiting")
      await after.open(id, "saved work")
      await checked.promise
      expect(after.state(id)).toBe("open")
      recovery.resolve()
      await disposed.promise
      expect(await after.release(id, "status")).toBe("released")
      expect(next.listedIn(id, "installed")).toBe(action === "request")
      await expect(after.open(id, "saved work")).rejects.toMatchObject({ refusal: { kind: "project-released" } })
    } finally {
      recovery.resolve()
      await after.dispose()
    }
  })

  test("cancel wins while the next idle report is still in flight", async () => {
    const id = projectAt("/cancel")
    const checking = deferred<void>()
    const idle = deferred<void>()
    let first = true
    const service = createAccountService({
      selectDirectories: testDirectories, isAt: () => true, recordTrustedAttach() {},
      openProject: async () => ({ async dispose() {} }),
      releasePollMs: 1,
      reserveIdle: async () => {
        if (first) { first = false; return undefined }
        checking.resolve()
        await idle.promise
        return () => {}
      },
    })
    service.openAdmission()
    try {
      const runtime = await service.open(id)
      expect(await service.release(id, "request")).toBe("waiting")
      await checking.promise
      const cancelled = service.release(id, "cancel")
      idle.resolve()
      expect(await cancelled).toBe("open")
      expect(await service.open(id)).toBe(runtime)
    } finally {
      await service.dispose()
    }
  })

  test("redial cannot slip between an ordinary close and a release commit", async () => {
    const id = projectAt("/closing")
    const committing = deferred<void>()
    const write = deferred<void>()
    const barrier = deferred<void>()
    let claims = 0
    let state: "waiting" | "released" | undefined
    const service = createAccountService({
      selectDirectories: testDirectories, isAt: () => true, recordTrustedAttach() {},
      releases: {
        read: () => state,
        async write(_id, next) {
          committing.resolve()
          await write.promise
          state = next
        },
      },
      openProject: async () => {
        claims++
        return { dispose: () => barrier.promise }
      },
    })
    service.openAdmission()
    await service.open(id)
    const closing = service.close(id, "idle")
    const redial = service.open(id, "client attach").catch((error: unknown) => error)
    const released = service.release(id, "request")
    await committing.promise
    barrier.resolve()
    await closing
    write.resolve()
    expect(await released).toBe("released")
    expect(await redial).toMatchObject({ refusal: { kind: "project-released" } })
    expect(claims).toBe(1)
    await service.dispose()
  })

  test("account shutdown holds the claim until the release write settles", async () => {
    const registry = createAccountProjectRegistry(accountAt(directory("fw-release-shutdown-")))
    const id = registry.open(directory("fw-release-project-")).id
    const releases = registry.projectReleases("installed")
    const committing = deferred<void>()
    const write = deferred<void>()
    const directories = registry.directories(id)
    const service = createAccountService({
      selectDirectories: registry.directories, isAt: registry.isAt, recordTrustedAttach: registry.register,
      claimProject: async () => ({ directories, claim: await claimProjectServing(directories, "installed") }),
      releases: {
        read: releases.read,
        async write(project, state) {
          committing.resolve()
          await write.promise
          await releases.write(project, state)
        },
      },
      openProject: async () => ({ async dispose() {} }),
      closeSharedResources: registry.dispose,
    })
    service.openAdmission()
    try {
      await service.open(id)
      const release = service.release(id, "request")
      await committing.promise
      const shutdown = service.dispose()
      await new Promise<void>((resolve) => setImmediate(resolve))
      const held = laneHoldsProject(directories.stateDir, "installed")
      write.resolve()
      expect(await release).toBe("released")
      await shutdown
      expect(held).toBe(true)
      expect(laneHoldsProject(directories.stateDir, "installed")).toBe(false)
    } finally {
      write.resolve()
      await service.dispose()
    }
  })

  test("release is fenced before shutdown, joins repeated requests and retries a failed dispose", async () => {
    const id = projectAt("/retry")
    const disposing = deferred<void>()
    const barrier = deferred<void>()
    let attempts = 0
    const service = createAccountService({
      selectDirectories: testDirectories, isAt: () => true, recordTrustedAttach() {},
      openProject: async () => ({ async dispose() {
        attempts++
        if (attempts === 1) throw new Error("flush failed")
        disposing.resolve()
        await barrier.promise
      } }),
    })
    service.openAdmission()
    await service.open(id)
    await expect(service.release(id, "request")).rejects.toThrow("flush failed")
    await expect(service.release(id, "status")).rejects.toThrow("flush failed")
    await expect(service.open(id, "device wake")).rejects.toMatchObject({ refusal: { kind: "project-released" } })
    const retry = service.release(id, "request")
    await disposing.promise
    const joined = service.release(id, "request")
    expect(service.released(id)).toBe(true)
    await expect(service.open(id)).rejects.toMatchObject({ refusal: { kind: "project-released" } })
    barrier.resolve()
    expect(await Promise.all([retry, joined])).toEqual(["released", "released"])
    expect(service.state(id)).toBeUndefined()
    expect(attempts).toBe(2)
    await service.dispose()
  })
})
