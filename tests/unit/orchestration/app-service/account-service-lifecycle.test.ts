import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"

import type { StartupDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import { createAccountService } from "../../../../src/orchestration/app-service/account/account-service.js"
import { createAccountSocketRouter } from "../../../../src/orchestration/app-service/account/connections/account-socket-router.js"
import { createProjectRuntime, type ProjectRuntime } from "../../../../src/orchestration/app-service/account/projects/project-runtime.js"
import { createRuntimeOwnership } from "../../../../src/orchestration/app-service/runtime/runtime-ownership.js"
import { runRuntimeShutdownBarrier } from "../../../../src/orchestration/app-service/runtime/runtime-shutdown.js"
import { encodeAccountAttach, newAccountAttachCredential } from "../../../../src/protocol/runtime/account-attach.js"
import { claimedAt, projectAt, testDirectories } from "../../../helpers/directories.js"
import { createProjectIdleReclaim } from "../../../../src/orchestration/app-service/account/projects/project-control-runtime.js"
import { IDLE_RECLAIM_DELETION_SETTLE_MS, IDLE_RECLAIM_INTERVAL_MS } from "../../../../src/orchestration/app-service/account/projects/idle-store-reclaim.js"
import { onFakeClock, takeTimers } from "../../../helpers/fake-clock.js"

// `testDirectories` answers the real path of a root that exists, and a hosted Windows runner has the folder `D:\a`.
const A = "/scratch/account-service/a"
const B = "/scratch/account-service/b"

const deferred = <T>() => Promise.withResolvers<T>()

test("idle reclaim keeps its hourly limit through project wakes, except after deletion", async () => {
  using clock = takeTimers()
  await using cleanup = new AsyncDisposableStack()
  const deadlines = new Map<ReturnType<typeof projectAt>, number>()
  const runs: string[] = []
  const open = (root: string) => {
    const owner = createProjectIdleReclaim(projectAt(root), deadlines, {
      blockers: async () => [],
      lastClientAction: Date.now,
      convert: () => false,
      start: () => {
        runs.push(root)
        return { settled: Promise.resolve(true), withdraw: async () => {} }
      },
    })
    cleanup.defer(() => owner.dispose())
    owner.check()
    return owner
  }
  const first = open(A)
  await clock.advance(60_000)
  await first.dispose()
  const second = open(A)
  second.check()
  open(B)
  await clock.advance(0)
  expect(runs).toEqual([A, B])
  await clock.advance(IDLE_RECLAIM_INTERVAL_MS - 60_001)
  expect(runs).toEqual([A, B])
  await clock.advance(1)
  expect(runs).toEqual([A, B, A])
  await second.dispose()
  const third = open(A)
  third.deletionStored()
  await clock.advance(IDLE_RECLAIM_DELETION_SETTLE_MS)
  expect(runs).toEqual([A, B, A, A])
  third.deletionStored()
  await third.dispose()
  open(A)
  await clock.advance(0)
  expect(runs).toEqual([A, B, A, A, A])
})

describe("AccountService monotonic lifecycle", () => {
  test("failed transport and rollback retain both errors and the claim until retry succeeds", async () => {
    const transport = new Error("transport startup failed")
    const rollback = new Error("rollback failed")
    const events: string[] = []
    let opens = 0
    let disposals = 0
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => { events.push("claim"); return claimedAt(id, { continues: false, release() { events.push("release") }, leave() {} }) },
      recordTrustedAttach: () => {},
      openProject: async (_id, _root, _phase, _claim, own) => {
        opens++
        const runtime = { dispose: async () => { events.push("dispose"); if (++disposals === 1) throw rollback } }
        own(runtime)
        if (opens === 1) throw transport
        return runtime
      },
    })
    service.openAdmission()
    const failure = await service.open(projectAt("/project")).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    if (!(failure instanceof AggregateError)) throw new TypeError("expected both open and rollback errors")
    expect(failure.errors).toEqual([transport, rollback])
    expect(events).toEqual(["claim", "dispose"])
    expect(service.state(projectAt("/project"))).toBe("failed")
    await service.open(projectAt("/project"))
    expect(events).toEqual(["claim", "dispose", "dispose", "release", "claim"])
    await service.dispose()
    expect(events).toEqual(["claim", "dispose", "dispose", "release", "claim", "dispose", "release"])
  })

  test("an idle close during failed transport startup retains failed rollback ownership until disposal succeeds", async () => {
    const transport = new Error("slow transport startup failed")
    const rollback = new Error("rollback failed")
    const startup = deferred<void>()
    const idle = deferred<void>()
    const closed = deferred<unknown>()
    const events: string[] = []
    let disposals = 0
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => { events.push("claim"); return claimedAt(id, { continues: false, release() { events.push("release") }, leave() {} }) },
      recordTrustedAttach: () => {},
      openProject: async (_id, { projectRoot: root }, _phase, _claim, own) => {
        const runtime = createProjectRuntime({
          projectRoot: root,
          idleGraceMs: 1,
          blockers: async () => [],
          onIdle: () => {
            const closing = service.close(projectAt(root), "idle")
            void closing.then(() => closed.resolve(undefined), closed.resolve)
            idle.resolve()
            return closing
          },
          closeEndpoint: async () => {},
          closeTransports: async () => {},
          runShutdownBarrier: async () => {
            events.push("dispose")
            if (++disposals === 1) throw rollback
          },
        })
        own(runtime)
        await startup.promise
        return runtime
      },
    })
    service.openAdmission()
    const opened = service.open(projectAt("/project")).catch((error: unknown) => error)
    try {
      await idle.promise
      expect(service.state(projectAt("/project"))).toBe("closing")
      startup.reject(transport)
      const failure = await opened
      expect(failure).toBeInstanceOf(AggregateError)
      if (!(failure instanceof AggregateError)) throw new TypeError("expected startup and rollback errors")
      expect(failure.errors).toEqual([transport, rollback])
      expect(await closed.promise).toBe(failure)
      expect(service.state(projectAt("/project"))).toBe("failed")
      expect(events).toEqual(["claim", "dispose"])
      await service.close(projectAt("/project"))
      expect(events).toEqual(["claim", "dispose", "dispose", "release"])
      expect(service.state(projectAt("/project"))).toBeUndefined()
    } finally {
      await service.dispose()
    }
  })

  test.each([true, false])("a project claim is held through close and passes continues=%s to an open with the same directories", async (continues) => {
    const events: string[] = []
    const received: StartupDirectories[] = []
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => { const claimed = claimedAt(id, { continues, release() { events.push(`release ${id}`) }, leave() {} }); received.push(claimed.directories); events.push(`claim ${id}`); return claimed },
      openProject: async (_id, directories, _phase, claim) => { const root = directories.projectRoot; received.push(directories); events.push(`open ${root} ${claim.continues}`); return { dispose: async () => { events.push(`dispose ${root}`) } } },
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    await service.open(projectAt("/project"))
    expect(events).toEqual(["claim /project", `open /project ${continues}`])
    expect(received).toHaveLength(2)
    expect(received[1]).toBe(received[0])
    await service.close(projectAt("/project"))
    expect(events).toEqual(["claim /project", `open /project ${continues}`, "dispose /project", "release /project"])
  })

  test("a refused claim rejects the open without opening anything, and a failed open releases its claim", async () => {
    const events: string[] = []
    let refuse = true
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => {
        if (refuse) throw new Error(`${id} is open in the dev lane (pid 4242)`)
        events.push("claim")
        return claimedAt(id, { continues: false, release() { events.push("release") }, leave() {} })
      },
      openProject: async () => { events.push("open"); throw new Error("no runtime today") },
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    await expect(service.open(projectAt("/project"))).rejects.toThrow("is open in the dev lane (pid 4242)")
    expect(events).toEqual([])
    expect(service.state(projectAt("/project"))).toBe("failed")

    refuse = false
    await expect(service.open(projectAt("/project"))).rejects.toThrow("no runtime today")
    expect(events).toEqual(["claim", "open", "release"])
  })

  test("a close that arrives while the open is recorded cannot be overwritten by that open", async () => {
    const disposing = deferred<void>()
    let closing: Promise<void> | undefined
    let opens = 0
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async () => ({ dispose: async () => { await disposing.promise } }),
      recordTrustedAttach: (id) => { opens += 1; closing = service.close(id) },
    })
    service.openAdmission()

    await service.open(projectAt("/project"), "explicit open")
    expect(service.state(projectAt("/project"))).toBe("closing")
    disposing.resolve()
    await closing
    expect(service.state(projectAt("/project"))).toBeUndefined()
    expect(opens).toBe(1)
  })

  test("closing admission stops the hub and refuses opens before the drain settles", async () => {
    const disposing = deferred<void>()
    let stops = 0
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async () => ({ dispose: async () => { await disposing.promise } }),
      recordTrustedAttach: () => {},
      startHub: () => ({ stop: () => { stops += 1 } }),
    })
    service.openAdmission()

    await service.open(projectAt("/project"))
    service.closeAdmission()
    expect(stops).toBe(1)
    await expect(service.open(projectAt("/other"))).rejects.toThrow("Account service is closing")

    const disposal = service.dispose()
    disposing.resolve()
    await disposal
    expect(service.state(projectAt("/project"))).toBeUndefined()
    expect(stops).toBe(1)
  })

  test("retains a failed release for retry before reopening", async () => {
    let disposals = 0
    let opens = 0
    let releases = 0
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => claimedAt(id, { continues: false, release() { releases++ }, leave() {} }),
      openProject: async () => {
        opens += 1
        return { dispose: async () => { disposals += 1; if (disposals === 1) throw new Error("release failed") } }
      },
      recordTrustedAttach: () => {},
    })
    service.openAdmission()

    await service.open(projectAt("/project"))
    await expect(service.close(projectAt("/project"))).rejects.toThrow("release failed")
    expect(service.state(projectAt("/project"))).toBe("failed")
    expect(releases).toBe(0)
    await service.close(projectAt("/project"))
    expect(releases).toBe(1)
    await service.open(projectAt("/project"))
    expect({ opens, disposals }).toEqual({ opens: 2, disposals: 2 })
  })

  test.each(["explicit open", "device wake"] as const)("%s survives delayed and transient connections but expires without a client", async (requester) => {
    await onFakeClock(async () => {
      const id = projectAt("/project")
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
      const service = createAccountService<ProjectRuntime>({
        selectDirectories: testDirectories,
        isAt: () => true,
        openProject: async (_, { projectRoot }) => createProjectRuntime({
          projectRoot, idleGraceMs: 1_000,
          blockers: async () => [],
          onIdle: (): Promise<void> => service.close(id, "idle"),
          closeEndpoint: async () => {}, closeTransports: async () => {}, runShutdownBarrier: async () => {},
        }),
        recordTrustedAttach: () => {},
      })
      service.openAdmission()
      try {
        const runtime = await service.open(id, requester)
        await wait(requester === "explicit open" ? 1_260 : 485)
        expect(service.state(id)).toBe("open")
        runtime.holdClient()()
        runtime.liveWorkChanged()
        await wait(1_500)
        expect(service.state(id)).toBe("open")
        expect(runtime.held()).toBe(false)
        const leave = runtime.holdClient()
        await wait(31_000)
        expect(service.state(id)).toBe("open")
        leave()
        await wait(1_001)
        expect(service.state(id)).toBeUndefined()

        const opening = service.open(id, "saved work")
        expect(await service.open(id, requester)).toBe(await opening)
        await wait(1_500)
        expect(service.state(id)).toBe("open")
        await wait(31_000)
        expect(service.state(id)).toBeUndefined()
      } finally { await service.dispose() }
    })
  })

  test("only the project whose last socket closed expires, and the next attach holds a new runtime", async () => {
    const expired = deferred<string>()
    const disposed: string[] = []
    const service = createAccountService<ProjectRuntime>({
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async (_id, { projectRoot: root }) => createProjectRuntime({
        projectRoot: root,
        idleGraceMs: 1,
        blockers: async () => [],
        onIdle: async (): Promise<void> => {
          await service.close(projectAt(root), "idle")
          expired.resolve(root)
        },
        closeEndpoint: async () => {},
        closeTransports: async () => {},
        runShutdownBarrier: async () => { disposed.push(root) },
      }),
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    const credential = newAccountAttachCredential()
    const router = createAccountSocketRouter({
      credential: Redacted.make(credential),
      answerCutover: async () => "busy",
      answerRestart: async () => "busy",
      browserLink: async () => { throw new Error("no browser in this test") },
      confirmEnded: async () => {},
      moduleRequest: async () => { throw new Error("no module service in this test") },
      feed: async () => { throw new Error("no feed in this test") },
      forgetProject: () => "unknown",
      projectOffers: (): never => { throw new Error("no picker in this test") },
      projectRows: () => Promise.reject(new Error("no Projects view in this test")),
      projectAct: () => Promise.reject(new Error("no act on a project in this test")),
      client: async () => ({ kind: "failed", error: "no client in this test" }),
      canonicalizeProjectRoot: (root) => root,
      openProject: async ({ projectRoot }) => {
        const runtime = await service.open(projectAt(projectRoot))
        return { receive: async () => {}, release: runtime.holdClient() }
      },
    })
    const attach = new TextEncoder().encode(encodeAccountAttach({ projectRoot: A, credential, intent: "runtime" }))
    try {
      const releaseB = (await service.open(projectAt(B))).holdClient()
      expect(await router.receive("first", attach)).toBe("accepted")
      const a = await service.open(projectAt(A))
      expect(a.held()).toBe(true)
      expect(await router.receive("second", attach)).toBe("accepted")
      router.close("first")
      expect(a.held()).toBe(true)
      router.close("second")
      expect(a.held()).toBe(false)
      expect(await expired.promise).toBe(A)
      expect(disposed).toEqual([A])
      expect(service.state(projectAt(A))).toBeUndefined()
      expect(service.state(projectAt(B))).toBe("open")

      expect(await router.receive("reopen", attach)).toBe("accepted")
      const reopened = await service.open(projectAt(A))
      expect(reopened).not.toBe(a)
      expect(reopened.held()).toBe(true)
      router.close("reopen")
      releaseB()
    } finally {
      await service.dispose()
    }
  })

  test("an idle close that fails leaves the project failed and never ends the account service", async () => {
    const unhandled: unknown[] = []
    const record = (reason: unknown): void => { unhandled.push(reason) }
    process.on("unhandledRejection", record)
    let barriers = 0
    try {
      const service = createAccountService({
        selectDirectories: testDirectories,
        isAt: () => true,
        openProject: async (_id, { projectRoot: root }) => {
          const runtime = createProjectRuntime({
            projectRoot: "/project",
            idleGraceMs: 1,
            blockers: async () => [],
            onIdle: () => service.close(projectAt(root)),
            closeEndpoint: async () => {},
            closeTransports: async () => {},
            // The first close fails, as a failed recovery rerun fails it.
            runShutdownBarrier: async () => { if (++barriers === 1) throw new Error("recovery failed") },
          })
          return { holdClient: () => runtime.holdClient(), dispose: () => runtime.dispose() }
        },
        recordTrustedAttach: () => {},
      })
      service.openAdmission()

      const project = await service.open(projectAt(A))
      project.holdClient()()
      await Bun.sleep(10)

      expect(unhandled).toEqual([])
      expect(service.state(projectAt(A))).toBe("failed")
      await service.dispose()
      expect(barriers).toBe(2)
    } finally {
      process.off("unhandledRejection", record)
    }
  })

  test("a project whose idle close failed reopens once its recovery can succeed", async () => {
    // The project's own shutdown graph, as its control runtime composes it:
    // the executor's close fails while its recovery cannot finish, and the
    // next open asks that owner again instead of repeating the failure.
    let recoveryFails = true
    let executorCloses = 0
    let opens = 0
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      openProject: async (_id, { projectRoot: root }) => {
        opens += 1
        const scope = createRuntimeOwnership(() => {})
        scope.own("executor", {}, async () => {
          executorCloses += 1
          if (recoveryFails) throw new Error("Flywheel could not restore this project's sessions.")
        })
        scope.own("state", {}, async () => {})
        scope.sequence("executor", "stop-runners", ["executor"])
        scope.sequence("state-worker", "release-state", ["state"])
        const shutdown = { owners: scope.complete() }
        const runtime = createProjectRuntime({
          projectRoot: "/project",
          idleGraceMs: 1,
          blockers: async () => [],
          onIdle: () => service.close(projectAt(root)),
          closeEndpoint: async () => {},
          closeTransports: async () => {},
          async runShutdownBarrier() {
            const result = await runRuntimeShutdownBarrier(shutdown)
            if (result.kind === "blocked") throw new Error(`project shutdown blocked at ${result.phase}`)
          },
        })
        return { holdClient: () => runtime.holdClient(), dispose: () => runtime.dispose() }
      },
      recordTrustedAttach: () => {},
    })
    service.openAdmission()

    await service.open(projectAt(A))
    await Bun.sleep(10)
    expect(service.state(projectAt(A))).toBe("failed")
    expect(executorCloses).toBe(1)

    recoveryFails = false
    const reopened = await service.open(projectAt(A))
    const release = reopened.holdClient()
    expect(service.state(projectAt(A))).toBe("open")
    expect(executorCloses).toBe(2)
    expect(opens).toBe(2)
    release()
    await service.dispose()
  })
})
