import { describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync, utimesSync } from "node:fs"
import { join } from "node:path"

import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { createAccountService } from "../../../../../src/orchestration/app-service/account/account-service.js"
import { claimProjectServing, projectServingPids } from "../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { ServeStartupFailure } from "../../../../../src/protocol/runtime/serve-handshake.js"
import type { StartupReached } from "../../../../../src/protocol/runtime/startup-steps.js"
import { claimedAt, projectAt, temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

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
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => { events.push(`claim ${id}`); return claimedAt(id, { continues: false, release() {}, leave() {} }) },
      openProject: async (_id, { projectRoot: root }) => { events.push(`open ${root}`); return { root, dispose: async () => {} } },
      recordTrustedAttach: () => {},
      startHub: () => ({ stop: () => { events.push("stop hub") } }),
    })

    const opened = service.open(projectAt("/project"))
    // An admitted open claims and opens within a few microtask turns.
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
    expect(events).toEqual([])
    // A waiting open is no slot, so it is no opening project either.
    expect(service.state(projectAt("/project"))).toBeUndefined()

    service.openAdmission()
    expect((await opened).root).toBe("/project")
    expect(events).toEqual(["claim /project", "open /project"])
    await service.dispose()
    expect(events).toEqual(["claim /project", "open /project", "stop hub"])
  })

  test("a power reservation refuses a device wake until cancellation or expiry", async () => {
    const reservation = join(directory("fw-power-"), "reservation")
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      powerReservation: reservation,
      openProject: async (_id, { projectRoot: root }) => ({ root, dispose: async () => {} }),
      recordTrustedAttach: async () => {},
    })
    service.openAdmission()
    try {
      writeFileSync(reservation, "")
      utimesSync(reservation, new Date(), new Date(Date.now() + 60_000))
      await expect(service.open(projectAt("/first"), "device wake")).rejects.toThrow("stopping")
      expect(service.slots().size).toBe(0)
      unlinkSync(reservation)
      expect((await service.open(projectAt("/first"), "device wake")).root).toBe("/first")
      writeFileSync(reservation, "")
      utimesSync(reservation, 0, 0)
      expect((await service.open(projectAt("/second"), "device wake")).root).toBe("/second")
    } finally {
      await service.dispose()
    }
  })

  test("closing admission refuses every open that waits for it, and the disposal settles", async () => {
    let claims = 0
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => { claims += 1; return claimedAt(id, { continues: false, release() {}, leave() {} }) },
      openProject: async (_id, { projectRoot: root }) => ({ root, dispose: async () => {} }),
      recordTrustedAttach: () => {},
    })

    const waiting = service.open(projectAt("/project"))
    service.closeAdmission()
    await expect(waiting).rejects.toThrow("Account service is closing")
    // An admission that opens after it closed admits nothing.
    service.openAdmission()
    await expect(service.open(projectAt("/other"))).rejects.toThrow("Account service is closing")
    await service.dispose()
    expect(claims).toBe(0)
  })

  test("joins concurrent opens of one project", async () => {
    const opening = deferred<Runtime>()
    let listed = false
    const firstPhases: StartupReached[] = []
    const secondPhases: StartupReached[] = []
    let report!: (reached: StartupReached) => void
    let entered = deferred<void>()
    let opened = 0
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async (_id, { projectRoot: root }, onStartupPhase) => {
        opened += 1
        report = onStartupPhase
        entered.resolve()
        await opening.promise
        return { root, dispose: async () => {} }
      },
      recordTrustedAttach: () => { listed = true },
    })
    service.openAdmission()

    const first = service.open(projectAt("/project"), "saved work", (phase) => firstPhases.push(phase))
    await entered.promise
    report({ step: "workspace-state" })
    const second = service.open(projectAt("/project"), "explicit open", (phase) => secondPhases.push(phase))
    const migration: StartupReached = { step: "stored-facts", pass: { label: "memory facts", step: 1, total: 2 } }
    report(migration)
    expect(firstPhases).toEqual([{ step: "workspace-state" }, migration])
    expect(secondPhases).toEqual(firstPhases)
    expect(opened).toBe(1)
    opening.resolve({ root: "unused", dispose: async () => {} })
    expect(await second).toBe(await first)
    expect(listed).toBe(true)
    report({ step: "sessions" })
    expect(firstPhases).toHaveLength(2)
    const late: StartupReached[] = []
    await service.open(projectAt("/project"), "client attach", (phase) => late.push(phase))
    expect(late).toEqual([])
    await service.close(projectAt("/project"))
    entered = deferred<void>()
    listed = false
    const reopenedPhases: StartupReached[] = []
    const reopened = service.open(projectAt("/project"), "client attach", (phase) => reopenedPhases.push(phase))
    expect(reopenedPhases).toEqual([])
    await entered.promise
    report({ step: "event-store" })
    await reopened
    expect(reopenedPhases).toEqual([{ step: "event-store" }])
    expect(listed).toBe(false)
    await service.dispose()
  })

  test("a reopen waits for disposal and storage reclaim before taking the project claim", async () => {
    const events: string[] = []
    const disposing = deferred<void>()
    const disposed = deferred<void>()
    const reclaiming = deferred<void>()
    const work = deferred<string>()
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => { events.push("claim"); return claimedAt(id, { continues: false, release() { events.push("release") }, leave() {} }) },
      openProject: async (_id, { projectRoot: root }) => ({ root, dispose: async () => {
        events.push("dispose")
        disposing.resolve()
        await disposed.promise
      } }),
      recordTrustedAttach: () => { events.push("open") },
    })
    service.openAdmission()
    await service.open(projectAt("/project"), "explicit open")

    const answer = service.closeFor(projectAt("/project"), "storage reclaim", { step: "storage-reclaim" }, () => {
      events.push("work")
      reclaiming.resolve()
      return work.promise
    })
    await disposing.promise
    const steps: StartupReached[] = []
    const reopened = service.open(projectAt("/project"), "explicit open", (reached) => { steps.push(reached) })
    expect(events).toEqual(["claim", "open", "dispose"])
    disposed.resolve()
    await reclaiming.promise
    expect(events).toEqual(["claim", "open", "dispose", "work"])
    expect(steps).toEqual([{ step: "storage-reclaim" }])
    expect(service.state(projectAt("/project"))).toBe("closing")

    work.resolve("done")
    expect(await answer).toBe("done")
    await reopened
    expect(events).toEqual(["claim", "open", "dispose", "work", "release", "claim", "open"])
    await service.dispose()
  })

  test("closes a project where its folder no longer is before it opens at the new place, also while it still opens", async () => {
    const id = projectAt("app-1")
    let root = "/work/app"
    const events: string[] = []
    const starting = deferred<void>()
    const service = createAccountService<Runtime>({
      selectDirectories: () => testDirectories(root),
      isAt: (_id, candidate) => candidate === root,
      claimProject: async () => { const at = root; events.push(`claim ${at}`); return claimedAt(projectAt(at), { continues: false, release() { events.push(`release ${at}`) }, leave() {} }) },
      openProject: async (_id, { projectRoot }) => {
        if (projectRoot === "/work/app") await starting.promise
        return { root: projectRoot, dispose: async () => { events.push(`dispose ${projectRoot}`) } }
      },
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    const first = service.open(id)
    await Promise.resolve()
    root = "/work/renamed"
    const second = service.open(id)
    starting.resolve()

    expect((await first).root).toBe("/work/app")
    const moved = await second
    expect(moved.root).toBe("/work/renamed")
    expect(events).toEqual(["claim /work/app", "dispose /work/app", "release /work/app", "claim /work/renamed"])
    // The next open finds it where it is.
    expect(await service.open(id)).toBe(moved)
    root = "/work/again"
    expect((await service.open(id)).root).toBe("/work/again")
    expect(events.slice(4)).toEqual(["dispose /work/renamed", "release /work/renamed", "claim /work/again"])
    await service.dispose()
  })

  test("runs work for a project that is not open, lets that work end the project's claim, and a failed close runs none", async () => {
    let claims = 0
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => { claims += 1; return claimedAt(id, { continues: false, release() { claims -= 1 }, leave() {} }) },
      openProject: async (_id, { projectRoot: root }) => ({ root, dispose: async () => { if (root === "/broken") throw new Error("dispose failed") } }),
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    expect(await service.closeFor(projectAt("/closed"), "storage reclaim", { step: "storage-reclaim" }, async () => "ran")).toBe("ran")
    expect(service.state(projectAt("/closed"))).toBeUndefined()

    await service.open(projectAt("/project"))
    expect(await service.closeFor(projectAt("/project"), "project ends", { step: "project-act" }, async (releaseClaim) => {
      const held = claims
      releaseClaim()
      return [held, claims]
    })).toEqual([1, 0])
    expect(claims).toBe(0)

    await service.open(projectAt("/broken"))
    let ran = false
    await expect(service.closeFor(projectAt("/broken"), "storage reclaim", { step: "storage-reclaim" }, async () => { ran = true })).rejects.toThrow("dispose failed")
    expect(ran).toBe(false)
    expect(service.state(projectAt("/broken"))).toBe("failed")
  })

  test("a holder removal failure retries the claim without disposing the project twice", async () => {
    const root = directory("fw-release-holder-")
    const id = projectAt(root)
    let disposals = 0
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async () => claimedAt(id, await claimProjectServing(testDirectories(root), "installed")),
      openProject: async () => ({ async dispose() { disposals++ } }),
      recordTrustedAttach() {},
    })
    service.openAdmission()
    try {
      await service.open(id)
      const folder = join(root, ".flywheel")
      const holder = readdirSync(folder).find((name) => name.startsWith("project-serving.installed.lock.shared.")) ?? expect.unreachable()
      const file = join(folder, holder)
      const parked = file + ".parked"
      renameSync(file, parked)
      mkdirSync(file)
      await expect(service.release(id, "request")).rejects.toThrow()
      rmdirSync(file)
      renameSync(parked, file)
      await expect(service.release(id, "status")).rejects.toThrow()
      expect(await service.release(id, "request")).toBe("released")
      expect(projectServingPids(projectStateDir(root), "installed")).toEqual([])
      expect(disposals).toBe(1)
    } finally {
      await service.dispose()
    }
  })

  test("a marker removal failure rejects the close and releases the disposed project", async () => {
    const root = directory("fw-close-marker-")
    const marker = join(root, ".flywheel", "project-serving.open")
    let disposals = 0
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => claimedAt(id, await claimProjectServing(testDirectories(id), "installed")),
      openProject: async (_id, project, _step, claim) => ({ root: project.projectRoot, dispose: async () => {
        disposals += 1
        claim.leave(undefined)
      } }),
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    await service.open(projectAt(root))
    unlinkSync(marker)
    mkdirSync(marker)
    try {
      await expect(service.close(projectAt(root))).rejects.toThrow()
      expect(service.state(projectAt(root))).toBeUndefined()
      expect(projectServingPids(projectStateDir(root), "installed")).toEqual([])
    } finally {
      rmdirSync(marker)
      await service.dispose()
    }
    expect(disposals).toBe(1)
  })

  test("records only a completed trusted attach and rolls back publication failure", async () => {
    let disposed = 0
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async (_id, { projectRoot: root }) => ({ root, dispose: async () => { disposed += 1 } }),
      recordTrustedAttach: () => { throw new Error("registry unavailable") },
    })
    service.openAdmission()

    const id = projectAt("/project")
    expect(await service.release(id, "request")).toBe("released")
    await expect(service.open(id, "explicit open")).rejects.toThrow("registry unavailable")
    expect(service.released(id)).toBe(true)
    expect(disposed).toBe(1)
    expect(service.state(projectAt("/project"))).toBe("failed")
  })

  test("an open that follows a failed one keeps why that one failed until it settles", async () => {
    const failure = new Error("file is not a database")
    const second = deferred<Runtime>()
    let opens = 0
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async () => {
        opens += 1
        if (opens === 1) throw failure
        return second.promise
      },
      recordTrustedAttach: () => {},
    })
    service.openAdmission()

    await expect(service.open(projectAt("/project"))).rejects.toBe(failure)
    const reopened = service.open(projectAt("/project"))
    expect(service.project(projectAt("/project"))).toMatchObject({ state: "opening", refused: failure })
    second.resolve({ root: "/project", dispose: async () => {} })
    await reopened
    expect(service.project(projectAt("/project"))).not.toHaveProperty("refused")
    await service.dispose()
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
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async () => opening.promise,
      recordTrustedAttach: () => {},
    })
    service.openAdmission()

    const opened = service.open(projectAt("/project"))
    const closed = service.close(projectAt("/project"))
    opening.resolve(runtime)
    await opened
    await expect(closed).rejects.toThrow("shutdown blocked")
    expect(service.state(projectAt("/project"))).toBe("failed")

    await service.close(projectAt("/project"))
    expect(disposals).toBe(2)
    expect(service.state(projectAt("/project"))).toBeUndefined()
  })

  test("a project that another system keeps open is one error record, then one count when it opens or the service ends", async () => {
    const logger = Log.create({ service: "account-service" })
    using error = spyOn(logger, "error").mockImplementation(() => {})
    using info = spyOn(logger, "info").mockImplementation(() => {})
    const counts = () => info.mock.calls.flatMap(([message, fields]) => String(message).startsWith("project open was refused again") ? [fields] : [])
    let failure: Error | undefined = new Error("refused", { cause: new ServeStartupFailure("open elsewhere", { kind: "open-on-another-system", since: 1, running: false }) })
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => {
        if (failure) throw failure
        return claimedAt(id, { continues: false, release() {}, leave() {} })
      },
      openProject: async (_id, { projectRoot: root }) => ({ root, dispose: async () => {} }),
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    const refuse = async (root: string, times: number) => { for (let open = 0; open < times; open += 1) await expect(service.open(projectAt(root))).rejects.toThrow() }

    await refuse("/project", 4)
    await refuse("/other", 3)
    expect(error).toHaveBeenCalledTimes(2)
    expect(counts()).toEqual([])
    const refused = failure
    failure = undefined
    await service.open(projectAt("/project"))
    expect(counts()).toEqual([expect.objectContaining({ projectRoot: "/project", refusals: 3 })])
    failure = refused
    await service.dispose()
    expect(counts().slice(1)).toEqual([expect.objectContaining({ projectRoot: "/other", refusals: 2 })])
  })

  test("every other failed open is recorded each time", async () => {
    using error = spyOn(Log.create({ service: "account-service" }), "error").mockImplementation(() => {})
    const service = createAccountService<Runtime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async () => { throw new Error("no memory") },
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    for (const _open of [1, 2, 3]) await expect(service.open(projectAt("/project"))).rejects.toThrow("no memory")
    expect(error).toHaveBeenCalledTimes(3)
    await service.dispose()
  })
})
