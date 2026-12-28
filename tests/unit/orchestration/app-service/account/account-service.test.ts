import { describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, rmdirSync, unlinkSync, writeFileSync, utimesSync } from "node:fs"
import { join } from "node:path"

import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { createAccountService } from "../../../../../src/orchestration/app-service/account/account-service.js"
import { claimProjectServing, projectServingPids } from "../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { ServeStartupFailure } from "../../../../../src/protocol/runtime/serve-handshake.js"
import type { StartupReached } from "../../../../../src/protocol/runtime/startup-steps.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

interface Runtime {
  readonly root: string
  dispose(): Promise<void>
}

const deferred = <T>() => Promise.withResolvers<T>()
const directory = temporaryDirectories()

describe("AccountService", () => {
  test("waits for admission before publishing a slot or claiming a project and keeps the hub until disposal", async () => {
    const events: string[] = []
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (root) => root,
      claimProject: async (root) => { events.push(`claim ${root}`); return { continues: false, release() {}, leave() {} } },
      openProject: async (root) => { events.push(`open ${root}`); return { root, dispose: async () => {} } },
      recordTrustedAttach: async () => {},
      startHub: () => ({ stop: () => { events.push("stop hub") } }),
    })

    const opened = service.open("/project")
    // An admitted open claims and opens within a few microtask turns.
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
    expect(events).toEqual([])
    // A waiting open is no slot, so it is no opening project either.
    expect(service.state("/project")).toBeUndefined()

    service.openAdmission()
    expect((await opened).root).toBe("/project")
    expect(events).toEqual(["claim /project", "open /project"])
    await service.dispose()
    expect(events).toEqual(["claim /project", "open /project", "stop hub"])
  })

  test("a power reservation refuses a device wake until cancellation or expiry", async () => {
    const reservation = join(directory("fw-power-"), "reservation")
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: root => root,
      powerReservation: reservation,
      openProject: async root => ({ root, dispose: async () => {} }),
      recordTrustedAttach: async () => {},
    })
    service.openAdmission()
    try {
      writeFileSync(reservation, "")
      utimesSync(reservation, new Date(), new Date(Date.now() + 60_000))
      await expect(service.open("/first", "device wake")).rejects.toThrow("stopping")
      expect(service.slots().size).toBe(0)
      unlinkSync(reservation)
      expect((await service.open("/first", "device wake")).root).toBe("/first")
      writeFileSync(reservation, "")
      utimesSync(reservation, 0, 0)
      expect((await service.open("/second", "device wake")).root).toBe("/second")
    } finally {
      await service.dispose()
    }
  })

  test("closing admission refuses every open that waits for it, and the disposal settles", async () => {
    let claims = 0
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (root) => root,
      claimProject: async () => { claims += 1; return { continues: false, release() {}, leave() {} } },
      openProject: async (root) => ({ root, dispose: async () => {} }),
      recordTrustedAttach: async () => {},
    })

    const waiting = service.open("/project")
    service.closeAdmission()
    await expect(waiting).rejects.toThrow("Account service is closing")
    // An admission that opens after it closed admits nothing.
    service.openAdmission()
    await expect(service.open("/other")).rejects.toThrow("Account service is closing")
    await service.dispose()
    expect(claims).toBe(0)
  })

  test("joins concurrent opens for one canonical root", async () => {
    const opening = deferred<Runtime>()
    const firstPhases: StartupReached[] = []
    const secondPhases: StartupReached[] = []
    let report!: (reached: StartupReached) => void
    let entered = deferred<void>()
    let opened = 0
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: () => "/canonical/project",
      openProject: async (root, onStartupPhase) => {
        opened += 1
        report = onStartupPhase
        entered.resolve()
        await opening.promise
        return { root, dispose: async () => {} }
      },
      recordTrustedAttach: async () => {},
    })
    service.openAdmission()

    const first = service.open("/alias-a", "client attach", (phase) => firstPhases.push(phase))
    await entered.promise
    report({ step: "workspace-state" })
    const second = service.open("/alias-b", "client attach", (phase) => secondPhases.push(phase))
    const migration: StartupReached = { step: "stored-facts", pass: { label: "memory facts", step: 1, total: 2 } }
    report(migration)
    expect(firstPhases).toEqual([{ step: "workspace-state" }, migration])
    expect(secondPhases).toEqual(firstPhases)
    expect(opened).toBe(1)
    opening.resolve({ root: "unused", dispose: async () => {} })
    expect(await second).toBe(await first)
    report({ step: "sessions" })
    expect(firstPhases).toHaveLength(2)
    const late: StartupReached[] = []
    await service.open("/alias-c", "client attach", (phase) => late.push(phase))
    expect(late).toEqual([])
    await service.close("/alias-a")
    entered = deferred<void>()
    const reopenedPhases: StartupReached[] = []
    const reopened = service.open("/alias-a", "client attach", (phase) => reopenedPhases.push(phase))
    expect(reopenedPhases).toEqual([])
    await entered.promise
    report({ step: "event-store" })
    await reopened
    expect(reopenedPhases).toEqual([{ step: "event-store" }])
    await service.dispose()
  })

  test("a reopen waits for disposal and storage reclaim before taking the project claim", async () => {
    const events: string[] = []
    const disposing = deferred<void>()
    const disposed = deferred<void>()
    const reclaiming = deferred<void>()
    const work = deferred<string>()
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (root) => root,
      claimProject: async () => { events.push("claim"); return { continues: false, release() { events.push("release") }, leave() {} } },
      openProject: async (root) => ({ root, dispose: async () => {
        events.push("dispose")
        disposing.resolve()
        await disposed.promise
      } }),
      recordTrustedAttach: async () => { events.push("open") },
    })
    service.openAdmission()
    await service.open("/project")

    const answer = service.closeFor("/project", "storage reclaim", { step: "storage-reclaim" }, () => {
      events.push("work")
      reclaiming.resolve()
      return work.promise
    })
    await disposing.promise
    const steps: StartupReached[] = []
    const reopened = service.open("/project", "client attach", (reached) => { steps.push(reached) })
    expect(events).toEqual(["claim", "open", "dispose"])
    disposed.resolve()
    await reclaiming.promise
    expect(events).toEqual(["claim", "open", "dispose", "work"])
    expect(steps).toEqual([{ step: "storage-reclaim" }])
    expect(service.state("/project")).toBe("closing")

    work.resolve("done")
    expect(await answer).toBe("done")
    await reopened
    expect(events).toEqual(["claim", "open", "dispose", "work", "release", "claim", "open"])
    await service.dispose()
  })

  test("runs work for a project that is not open, and a failed close runs none", async () => {
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (root) => root,
      openProject: async (root) => ({ root, dispose: async () => { if (root === "/broken") throw new Error("dispose failed") } }),
      recordTrustedAttach: async () => {},
    })
    service.openAdmission()
    expect(await service.closeFor("/closed", "storage reclaim", { step: "storage-reclaim" }, async () => "ran")).toBe("ran")
    expect(service.state("/closed")).toBeUndefined()

    await service.open("/broken")
    let ran = false
    await expect(service.closeFor("/broken", "storage reclaim", { step: "storage-reclaim" }, async () => { ran = true })).rejects.toThrow("dispose failed")
    expect(ran).toBe(false)
    expect(service.state("/broken")).toBe("failed")
  })

  test("a marker removal failure rejects the close and releases the disposed project", async () => {
    const root = directory("fw-close-marker-")
    const marker = join(root, ".flywheel", "project-serving.open")
    let disposals = 0
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (project) => project,
      claimProject: (project) => claimProjectServing(project, "installed"),
      openProject: async (project, _step, claim) => ({ root: project, dispose: async () => {
        disposals += 1
        claim.leave(undefined)
      } }),
      recordTrustedAttach: async () => {},
    })
    service.openAdmission()
    await service.open(root)
    unlinkSync(marker)
    mkdirSync(marker)
    try {
      await expect(service.close(root)).rejects.toThrow()
      expect(service.state(root)).toBeUndefined()
      expect(projectServingPids(root, "installed")).toEqual([])
    } finally {
      rmdirSync(marker)
      await service.dispose()
    }
    expect(disposals).toBe(1)
  })

  test("records only a completed trusted attach and rolls back publication failure", async () => {
    let disposed = 0
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (root) => root,
      openProject: async (root) => ({ root, dispose: async () => { disposed += 1 } }),
      recordTrustedAttach: async () => { throw new Error("registry unavailable") },
    })
    service.openAdmission()

    await expect(service.open("/project")).rejects.toThrow("registry unavailable")
    expect(disposed).toBe(1)
    expect(service.state("/project")).toBe("failed")
  })

  test("retains a runtime for retry when close during open reaches a failed disposal", async () => {
    const opening = deferred<Runtime>()
    let disposals = 0
    const runtime = {
      root: "/project",
      dispose: async () => {
        disposals += 1
        if (disposals === 1) throw new Error("shutdown blocked")
      },
    }
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (root) => root,
      openProject: async () => opening.promise,
      recordTrustedAttach: async () => {},
    })
    service.openAdmission()

    const opened = service.open("/project")
    const closed = service.close("/project")
    opening.resolve(runtime)
    await opened
    await expect(closed).rejects.toThrow("shutdown blocked")
    expect(service.state("/project")).toBe("failed")

    await service.close("/project")
    expect(disposals).toBe(2)
    expect(service.state("/project")).toBeUndefined()
  })

  test("a project that another system keeps open is one error record, then one count when it opens or the service ends", async () => {
    const logger = Log.create({ service: "account-service" })
    using error = spyOn(logger, "error").mockImplementation(() => {})
    using info = spyOn(logger, "info").mockImplementation(() => {})
    const counts = () => info.mock.calls.flatMap(([message, fields]) => String(message).startsWith("project open was refused again") ? [fields] : [])
    let failure: Error | undefined = new Error("refused", { cause: new ServeStartupFailure("open elsewhere", { kind: "open-on-another-system", since: 1, running: false }) })
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (root) => root,
      claimProject: async () => {
        if (failure) throw failure
        return { continues: false, release() {}, leave() {} }
      },
      openProject: async (root) => ({ root, dispose: async () => {} }),
      recordTrustedAttach: async () => {},
    })
    service.openAdmission()
    const refuse = async (root: string, times: number) => { for (let open = 0; open < times; open += 1) await expect(service.open(root)).rejects.toThrow() }

    await refuse("/project", 4)
    await refuse("/other", 3)
    expect(error).toHaveBeenCalledTimes(2)
    expect(counts()).toEqual([])
    const refused = failure
    failure = undefined
    await service.open("/project")
    expect(counts()).toEqual([expect.objectContaining({ projectRoot: "/project", refusals: 3 })])
    failure = refused
    await service.dispose()
    expect(counts().slice(1)).toEqual([expect.objectContaining({ projectRoot: "/other", refusals: 2 })])
  })

  test("every other failed open is recorded each time", async () => {
    using error = spyOn(Log.create({ service: "account-service" }), "error").mockImplementation(() => {})
    const service = createAccountService<Runtime>({
      canonicalizeProjectRoot: (root) => root,
      openProject: async () => { throw new Error("no memory") },
      recordTrustedAttach: async () => {},
    })
    service.openAdmission()
    for (const _open of [1, 2, 3]) await expect(service.open("/project")).rejects.toThrow("no memory")
    expect(error).toHaveBeenCalledTimes(3)
    await service.dispose()
  })
})
