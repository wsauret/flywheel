import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createReplacementHandoffs, type ReplacementHandoffsOptions } from "../../../../../src/orchestration/app-service/account/replacement-handoffs.js"
import { decodeProjectStateRequest, encodeProjectStateRequest } from "../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { processStart } from "../../../../../src/infra/process/container/process-container.js"
import { encodeHolderText, processHolders } from "../../../../../src/infra/process/process-holder.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"
import { fixture, settle } from "../_executor-generations-fixture.js"

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function account() {
  const root = mkdtempSync(join(tmpdir(), "flywheel-replacement-handoffs-"))
  const registry = createAccountProjectRegistry({ userDataRoot: join(root, "account") })
  cleanups.push(async () => {
    await registry.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const project = (name: string): string => {
    const projectRoot = join(root, name)
    mkdirSync(projectRoot)
    return projectRoot
  }
  const roots = (): (readonly string[])[] => registry.replacementHandoffs("installed").map((row) => [...row.projectRoots].sort())
  return { root, registry, project, roots }
}

/** An open project as the account reaches it: its executor, which records
 *  every handoff command it was sent and whose answer the test may make
 *  fail, whether a surface holds the project, and its browser endpoint,
 *  whose opens `browsers` records. */
/** An account that holds no project awake for the phone. */
const noPhone = { awakeForPhone: () => false, holdAwakeForPhone: async (): Promise<void> => {} }

function openedProject(calls: string[], name: string, fail: (handoffId: string) => boolean = () => false, surface: { readonly held?: boolean; readonly browsers?: string[] } = {}) {
  return {
    composition: {
      async recoveryReady() { return true },
      async handoff(kind: "interrupt_for_replacement" | "continue_after_replacement", handoffId: string) {
        if (fail(handoffId)) throw new Error(`${name} executor is recovering`)
        calls.push(`${name}:${kind}:${handoffId}`)
        return kind === "interrupt_for_replacement" && name === "idle" ? [] : [`${name}-session`]
      },
    },
    holdClient: () => () => {},
    held: () => surface.held === true,
    async openBrowser() {
      surface.browsers?.push(name)
      return `http://127.0.0.1/${name}`
    },
  }
}

/** Opens each named project from `projects`, counting holds. */
function opener(projects: ReadonlyMap<string, ReturnType<typeof openedProject>>, held: { count: number }, refuse: (projectRoot: string) => boolean = () => false): ReplacementHandoffsOptions["open"] {
  return async (projectRoot) => {
    if (refuse(projectRoot)) throw new Error("project store is locked")
    const found = projects.get(projectRoot)
    if (!found) throw new Error(`unexpected open of ${projectRoot}`)
    return { ...found, holdClient: () => { held.count += 1; return () => { held.count -= 1 } } }
  }
}

async function until(label: string, accept: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!accept()) {
    if (Date.now() > deadline) throw new Error(`${label} did not happen`)
    await Bun.sleep(2)
  }
}

function disposableHandoffs(handoffs: ReturnType<typeof createReplacementHandoffs>) {
  return Object.assign(handoffs, { [Symbol.dispose]: () => handoffs.dispose() })
}

function retiredOwners(): readonly [string, string] {
  const own = processHolders.own()
  const executor = processStart(process.ppid)
  if (!own || executor.kind !== "process") throw new Error("cannot read the test processes' identities")
  return [
    encodeHolderText(process.pid, { ...own, start: own.start === "0" ? "1" : "0" }),
    encodeHolderText(process.ppid, { ...own, start: executor.start === "0" ? "1" : "0" }),
  ]
}

describe("replacement handoffs", () => {
  test("a live or unreadable stamped executor blocks both opens and keeps the witness for retry", async () => {
    const { registry, project } = account()
    const root = project("previous")
    const accountIdentity = processHolders.own()
    const executor = processStart(process.ppid)
    if (!accountIdentity || executor.kind !== "process") throw new Error("cannot read the test processes' identities")
    const witness = {
      handoffId: "recovery",
      ownerStamps: [retiredOwners()[0], encodeHolderText(process.ppid, { ...accountIdentity, start: executor.start })],
    }
    await registry.recordReplacementHandoff("installed", {
      ...witness, requestedAt: 1, predecessorPid: process.pid, projectRoots: [root], phoneAwakeRoots: [],
    })
    const state = processHolders.state
    const retry = Promise.withResolvers<void>()
    let next: "alive" | "unknown" | "gone" = "alive"
    using _holder = spyOn(processHolders, "state").mockImplementation((record) => {
      if (record.pid !== process.ppid || next === "alive") return state(record)
      return next === "unknown" ? { kind: "unknown", reason: "identity unavailable" } : { kind: "gone", proof: "absent" }
    })
    const calls: string[] = []
    using open = spyOn({ open: async () => openedProject(calls, "previous") }, "open")
    using successor = disposableHandoffs(createReplacementHandoffs({
      lane: "installed", ...noPhone, registry, openProjects: () => new Map(), open, retryDelayMs: () => { retry.resolve(); return 2 },
    }))

    expect(() => successor.predecessor(root)).toThrow("(alive)")
    const continued = successor.continueAll()
    await Promise.race([retry.promise, continued])
    expect(open).not.toHaveBeenCalled()
    expect(registry.replacementHandoffs("installed").map((row) => row.handoffId)).toEqual(["recovery"])
    next = "unknown"
    expect(() => successor.predecessor(root)).toThrow("(unknown)")
    next = "gone"
    expect(() => successor.predecessor(root, false)).toThrow("has not released this project")
    expect(successor.predecessor(root)).toEqual({ predecessorPids: [], recovery: witness })
    await continued
    expect(calls).toEqual(["previous:continue_after_replacement:recovery"])
    expect(registry.replacementHandoffs("installed")).toEqual([])
  })

  test("successor lookup and settlement do not reread the lane for each project", async () => {
    const { registry, project } = account()
    const count = countStateRequests(registry)
    const calls: string[] = []
    const projects = new Map<string, ReturnType<typeof openedProject>>()
    for (let index = 0; index < 32; index += 1) {
      const name = `project-${index}`
      const root = project(name)
      projects.set(root, openedProject(calls, name))
      await registry.recordReplacementHandoff("installed", {
        handoffId: name, requestedAt: index, predecessorPid: process.pid, projectRoots: [root], phoneAwakeRoots: [],
        ownerStamps: retiredOwners(),
      })
    }
    const open = opener(projects, { count: 0 })
    using successor = disposableHandoffs(createReplacementHandoffs({
      lane: "installed", ...noPhone, registry: count.reader, openProjects: () => new Map(),
      open: (root) => { successor.predecessor(root); return open(root) },
    }))

    await successor.continueAll()
    expect(calls).toHaveLength(projects.size)
    expect(registry.replacementHandoffs("installed")).toEqual([])
    const requests = count.take()
    expect(requests.filter((request) => request.method === "replacementHandoffs")).toHaveLength(1)
    expect(requests.filter((request) => request.method === "replacementHandoff")).toHaveLength(0)
    expect(requests.filter((request) => request.method === "retireReplacementHandoff")).toHaveLength(projects.size)
  })

  test("a failed readiness check keeps the witness and a settled empty claim starts no work", async () => {
    const { registry, project } = account()
    const root = project("waiting")
    await registry.recordReplacementHandoff("installed", {
      handoffId: "pending", requestedAt: 1, predecessorPid: process.pid, projectRoots: [root], phoneAwakeRoots: [],
      ownerStamps: retiredOwners(),
    })
    const retry = Promise.withResolvers<void>()
    const calls: string[] = []
    const runtime = openedProject(calls, "waiting")
    let settled = false
    runtime.composition.recoveryReady = async () => {
      if (!settled) throw new Error("claim is waiting for retry")
      return false
    }
    using successor = disposableHandoffs(createReplacementHandoffs({
      lane: "installed", ...noPhone, registry, openProjects: () => new Map(), open: async () => runtime,
      retryDelayMs: () => { retry.resolve(); return 2 },
    }))
    const continued = successor.continueAll()
    await Promise.race([retry.promise, continued])
    expect(calls).toEqual([])
    expect(registry.replacementHandoffs("installed")).toHaveLength(1)
    settled = true
    await continued
    expect(calls).toEqual([])
    expect(registry.replacementHandoffs("installed")).toEqual([])
  })

  test("a failed claim retains its generation witness through retry, and a new executor gets a new witness", async () => {
    const claimed: string[] = []
    const released: string[] = []
    let next = 0
    const f = fixture({
      recovery: {
        prepare: async () => ({ handoffId: `generation-${++next}`, ownerStamps: [] }),
        finish: async (witness) => { released.push(witness.handoffId) },
      },
      execution: async (operation) => {
        if (operation.kind === "generation.close") return { kind: "ok" }
        const request = decodeProjectStateRequest(encodeProjectStateRequest({ id: 1, lane: "execution", operation: { ...operation, projectId: "project" } }))
        if (request?.operation.kind !== "generation.recover" || !request.operation.recovery) throw new Error("missing recovery witness")
        claimed.push(request.operation.recovery.handoffId)
        return claimed.length === 1 ? { kind: "refused", reason: "unsafe-recovery" } : { kind: "ok" }
      },
    })
    await settle()
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    expect(claimed).toEqual(["generation-1"])
    expect(released).toEqual([])
    const restart = f.generations.serving("runtime")
    await f.clock.advance(1_000)
    await restart
    expect(released).toEqual(["generation-1"])
    await f.generations.close()
    expect(claimed).toEqual(["generation-1", "generation-1", "generation-2"])
    expect(released).toEqual(["generation-1", "generation-2"])
  })

  test("an unexpected exit leaves only this lane's serving generations for the successor, without opening a browser", async () => {
    const { registry, project } = account()
    const busy = project("busy")
    const idle = project("idle")
    const other = project("other")
    const calls: string[] = []
    const browsers: string[] = []
    const held = { count: 0 }
    const projects = new Map([[busy, openedProject(calls, "busy", undefined, { browsers })]])
    const options = { ...noPhone, registry, openProjects: () => projects, open: opener(projects, held) }
    const predecessor = createReplacementHandoffs({ lane: "installed", ...options })
    const live = await predecessor.prepareRecovery(busy, process.ppid)
    const clean = await predecessor.prepareRecovery(idle, process.ppid)
    await predecessor.finishRecovery(idle, clean.handoffId, false)
    const dev = createReplacementHandoffs({ lane: "dev", ...options })
    await dev.prepareRecovery(other, process.ppid)
    await predecessor.continueAll()
    expect(calls).toEqual([])
    predecessor.dispose()

    using _exited = spyOn(processHolders, "state").mockReturnValue({ kind: "gone", proof: "absent" })
    const successor = createReplacementHandoffs({ lane: "installed", ...options })
    expect(successor.predecessor(busy)).toEqual({ predecessorPids: [], recovery: live })
    expect(successor.predecessor(idle).recovery).toBeUndefined()
    expect(successor.predecessor(other).recovery).toBeUndefined()
    await Promise.all([successor.continueAll(), successor.continueAll()])
    expect(calls).toEqual([`busy:continue_after_replacement:${live.handoffId}`])
    expect(browsers).toEqual([])
    expect(held.count).toBe(0)
    expect(registry.replacementHandoffs("installed")).toEqual([])
    expect(registry.replacementHandoffs("dev")).toHaveLength(1)
    successor.dispose()
    dev.dispose()
  })

  test("an executor loss wakes only its project, retaining both IDs if the service stops during continuation", async () => {
    const { registry, project } = account()
    const root = project("busy")
    const calls: string[] = []
    const held = { count: 0 }
    const projects = new Map([[root, openedProject(calls, "busy")]])
    const options = { lane: "installed" as const, ...noPhone, registry, openProjects: () => projects, open: opener(projects, held) }
    const service = createReplacementHandoffs(options)
    const lost = await service.prepareRecovery(root, process.ppid)
    await service.finishRecovery(root, lost.handoffId, true)
    await until("executor recovery retired", () => registry.replacementHandoffs("installed").length === 0)
    expect(calls).toEqual([`busy:continue_after_replacement:${lost.handoffId}`])
    expect(registry.replacementHandoffs("installed")).toEqual([])

    const cut = await service.prepareRecovery(root, process.ppid)
    service.dispose()
    await service.finishRecovery(root, cut.handoffId, true)
    expect(calls).toHaveLength(1)
    const interrupted = createReplacementHandoffs(options)
    const newest = await interrupted.prepareRecovery(root, process.ppid)
    interrupted.dispose()
    using _exited = spyOn(processHolders, "state").mockReturnValue({ kind: "gone", proof: "absent" })
    const successor = createReplacementHandoffs(options)
    expect(successor.predecessor(root).recovery).toEqual(newest)
    await successor.continueAll()
    expect(calls.slice(1)).toEqual([`busy:continue_after_replacement:${cut.handoffId}`, `busy:continue_after_replacement:${newest.handoffId}`])
    expect(registry.replacementHandoffs("installed")).toEqual([])
    successor.dispose()
  })

  test("a replacement writes its row with no project open, and a project whose executor serves during the handoff joins it", async () => {
    const { registry, project, roots } = account()
    const late = project("late")
    const handoffs = createReplacementHandoffs({ lane: "installed", ...noPhone, registry, openProjects: () => new Map(), open: async () => { throw new Error("unused") } })

    await handoffs.handOff("h1")
    expect(roots()).toEqual([[]])
    await handoffs.join(late)
    await handoffs.join(late)
    expect(roots()).toEqual([[late]])
  })

  test("a handoff whose row failed to persist never authorizes successor-only recovery", async () => {
    const { registry, project } = account()
    const root = project("unrecorded")
    const handoffs = createReplacementHandoffs({
      lane: "installed", ...noPhone,
      registry: { ...registry, recordReplacementHandoff: async () => { throw new Error("disk full") } },
      openProjects: () => new Map([[root, openedProject([], "unrecorded")]]),
      open: async () => { throw new Error("unused") },
    })
    await expect(handoffs.handOff("unwritten")).rejects.toThrow("disk full")
    expect(await handoffs.recordProjectStopped(root, { continuations: 1, handovers: 0 })).toBe(false)
  })

  test("the cut names all open projects until their stops rule out work, commands and held surfaces", async () => {
    const { registry, project, roots } = account()
    const empty = project("empty")
    const busy = project("busy")
    const silent = project("silent")
    const viewed = project("viewed")
    const calls: string[] = []
    const handoffs = createReplacementHandoffs({
      lane: "installed",
      ...noPhone,
      registry,
      openProjects: () => new Map([[empty, openedProject(calls, "empty")], [busy, openedProject(calls, "busy")], [silent, openedProject(calls, "silent")], [viewed, openedProject(calls, "viewed", () => false, { held: true })]]),
      open: async () => { throw new Error("unused") },
    })
    await handoffs.handOff("h1")

    const [row, ...others] = registry.replacementHandoffs("installed")
    expect(others).toEqual([])
    if (!row) throw new Error("no handoff row")
    expect(row.handoffId).toBe("h1")
    expect([...row.projectRoots].sort()).toEqual([busy, empty, silent, viewed].sort())
    expect(row.predecessorPid).toBe(process.pid)
    expect(handoffs.predecessorPids(busy)).toEqual([])
    expect(calls.sort()).toEqual([
      "busy:interrupt_for_replacement:h1", "empty:interrupt_for_replacement:h1",
      "silent:interrupt_for_replacement:h1", "viewed:interrupt_for_replacement:h1",
    ])

    expect(await handoffs.recordProjectStopped(empty, { continuations: 0, handovers: 0 })).toBe(false)
    // `busy` holds one continuation row and one handover row for the successor.
    expect(await handoffs.recordProjectStopped(busy, { continuations: 1, handovers: 1 })).toBe(true)
    // A surface held `viewed` at the cut, so it stays named with no work to continue.
    expect(await handoffs.recordProjectStopped(viewed, { continuations: 0, handovers: 0 })).toBe(true)
    // `silent` never reports, as after a crash or a stop past its deadline, so it stays named.
    expect(roots()).toEqual([[busy, silent, viewed].sort()])
  })

  test("the successor serves each named project's browser endpoint again, so a page that redials its project's own address finds it", async () => {
    const { registry, project } = account()
    const viewed = project("viewed")
    await registry.recordReplacementHandoff("installed", { handoffId: "h1", requestedAt: 1, predecessorPid: process.pid, projectRoots: [viewed], phoneAwakeRoots: [] })
    const calls: string[] = []
    const browsers: string[] = []
    const held = { count: 0 }
    const projects = new Map([[viewed, openedProject(calls, "viewed", () => false, { browsers })]])
    const handoffs = createReplacementHandoffs({ lane: "installed", ...noPhone, registry, openProjects: () => new Map(), open: opener(projects, held) })

    expect(handoffs.predecessorPids(viewed)).toEqual([process.pid])
    await handoffs.continueAll()

    expect(browsers).toEqual(["viewed"])
    expect(calls).toEqual(["viewed:continue_after_replacement:h1"])
    // The duty leaves the project to its idle grace, which a reattached surface holds.
    expect(held.count).toBe(0)
    expect(registry.replacementHandoffs("installed")).toEqual([])
  })

  test("the row names a project the phone held awake at the cut whose stop handed commands over", async () => {
    const { registry, project } = account()
    const woken = project("woken")
    const wokenResumed = project("woken-resumed")
    const quiet = project("quiet")
    const calls: string[] = []
    const awakeAtCut = new Set([woken, wokenResumed])
    const handoffs = createReplacementHandoffs({
      lane: "installed", registry, open: async () => { throw new Error("unused") },
      openProjects: () => new Map([[woken, openedProject(calls, "woken")], [wokenResumed, openedProject(calls, "woken-resumed")], [quiet, openedProject(calls, "quiet")]]),
      awakeForPhone: (projectRoot) => awakeAtCut.has(projectRoot),
      holdAwakeForPhone: async () => { throw new Error("the predecessor holds nothing awake") },
    })
    await handoffs.handOff("h1")
    // The phone's hold ends with the project's close; the cut already read it.
    awakeAtCut.clear()

    await handoffs.recordProjectStopped(woken, { continuations: 0, handovers: 1 })
    await handoffs.recordProjectStopped(wokenResumed, { continuations: 1, handovers: 0 })
    await handoffs.recordProjectStopped(quiet, { continuations: 0, handovers: 1 })

    expect(registry.replacementHandoffs("installed").map((row) => row.phoneAwakeRoots)).toEqual([[woken]])
  })

  test("the successor holds a continued project awake for the phone only when its row names it so", async () => {
    const { registry, project } = account()
    const woken = project("woken")
    const quiet = project("quiet")
    await registry.recordReplacementHandoff("installed", { handoffId: "h1", requestedAt: 1, predecessorPid: process.pid, projectRoots: [woken, quiet], phoneAwakeRoots: [woken] })
    const calls: string[] = []
    const projects = new Map([[woken, openedProject(calls, "woken")], [quiet, openedProject(calls, "quiet")]])
    const awake: string[] = []
    const handoffs = createReplacementHandoffs({
      lane: "installed", registry, openProjects: () => new Map(), open: opener(projects, { count: 0 }),
      awakeForPhone: () => false,
      holdAwakeForPhone: async (projectRoot) => { awake.push(projectRoot) },
    })

    await handoffs.continueAll()

    expect(calls.toSorted()).toEqual(["quiet:continue_after_replacement:h1", "woken:continue_after_replacement:h1"])
    expect(awake).toEqual([woken])
  })

  test("a service never continues a handoff it recorded itself", async () => {
    const { registry, project, roots } = account()
    const open = project("open")
    const calls: string[] = []
    const held = { count: 0 }
    const projects = new Map([[open, openedProject(calls, "open")]])
    const handoffs = createReplacementHandoffs({ lane: "installed", ...noPhone, registry, openProjects: () => projects, open: opener(projects, held), retryDelayMs: () => 1 })

    await handoffs.handOff("h1")
    // The project's next executor generation becomes ready in this same
    // service and joins the handoff. A continuation pass that reads the rows
    // now continues nothing here.
    await handoffs.join(open)
    await handoffs.continueAll()

    expect(calls).toEqual(["open:interrupt_for_replacement:h1"])
    expect(roots()).toEqual([[open]])
  })

  test("a duty still retrying a predecessor's row never takes up the handoff this service recorded", async () => {
    const { registry, project } = account()
    const shared = project("shared")
    await registry.recordReplacementHandoff("installed", { handoffId: "old", requestedAt: 1, predecessorPid: process.pid, projectRoots: [shared], phoneAwakeRoots: [] })
    const calls: string[] = []
    const held = { count: 0 }
    let failing = true
    const failed = Promise.withResolvers<void>()
    const projects = new Map([[shared, openedProject(calls, "shared", () => { if (failing) failed.resolve(); return failing })]])
    const handoffs = createReplacementHandoffs({ lane: "installed", ...noPhone, registry, openProjects: () => projects, open: opener(projects, held), retryDelayMs: () => 5 })

    const continued = handoffs.continueAll()
    // The duty's first attempt has failed, so it waits to retry.
    await failed.promise
    failing = false
    await handoffs.handOff("mine")
    await continued

    expect(calls).toContain("shared:continue_after_replacement:old")
    expect(calls).not.toContain("shared:continue_after_replacement:mine")
    expect(registry.replacementHandoffs("installed").map((row) => row.handoffId)).toEqual(["mine"])
    handoffs.dispose()
  })

  test("a continuation that fails is retried on its own, with no executor event, and each project continues independently", async () => {
    const { root, registry, project, roots } = account()
    const steady = project("steady")
    const flaky = project("flaky")
    const locked = project("locked")
    const deleted = join(root, "deleted")
    await registry.recordReplacementHandoff("installed", { handoffId: "h1", requestedAt: 1, predecessorPid: process.pid, projectRoots: [steady, flaky, locked, deleted], phoneAwakeRoots: [] })
    const calls: string[] = []
    const held = { count: 0 }
    let flakyFailures = 1
    let lockedOpen = false
    const projects = new Map([
      [steady, openedProject(calls, "steady")],
      [flaky, openedProject(calls, "flaky", () => flakyFailures-- > 0)],
      [locked, openedProject(calls, "locked")],
    ])
    const handoffs = createReplacementHandoffs({
      lane: "installed",
      ...noPhone,
      registry,
      openProjects: () => new Map(),
      open: opener(projects, held, (projectRoot) => projectRoot === locked && !lockedOpen),
      retryDelayMs: () => 2,
    })

    const continued = handoffs.continueAll()
    // The project that opens continues at once, and the one whose first
    // continuation failed continues on its retry, while the locked project
    // keeps retrying.
    await until("steady and flaky continued", () => calls.includes("steady:continue_after_replacement:h1") && calls.includes("flaky:continue_after_replacement:h1"))
    await until("row narrowed", () => JSON.stringify(roots()) === JSON.stringify([[locked]]))
    expect(calls.filter((call) => call.startsWith("flaky:"))).toEqual(["flaky:continue_after_replacement:h1"])

    lockedOpen = true
    await continued
    expect(calls.filter((call) => call.startsWith("locked:"))).toEqual(["locked:continue_after_replacement:h1"])
    // A project whose directory is gone has nothing to continue and leaves the row.
    expect(registry.replacementHandoffs("installed")).toEqual([])
    expect(held.count).toBe(0)
  })

  test("an older handoff whose continuation fails never holds a newer handoff of the same project", async () => {
    const { registry, project } = account()
    const shared = project("shared")
    await registry.recordReplacementHandoff("installed", { handoffId: "old", requestedAt: 1, predecessorPid: process.pid, projectRoots: [shared], phoneAwakeRoots: [] })
    await registry.recordReplacementHandoff("installed", { handoffId: "new", requestedAt: 2, predecessorPid: process.pid, projectRoots: [shared], phoneAwakeRoots: [] })
    const calls: string[] = []
    const held = { count: 0 }
    let oldUnreadable = true
    const projects = new Map([[shared, openedProject(calls, "shared", (handoffId) => handoffId === "old" && oldUnreadable)]])
    const handoffs = createReplacementHandoffs({ lane: "installed", ...noPhone, registry, openProjects: () => new Map(), open: opener(projects, held), retryDelayMs: () => 2 })

    const continued = handoffs.continueAll()
    // While the older row still fails, the newer one continues and retires.
    await until("newer handoff continued", () => calls.includes("shared:continue_after_replacement:new"))
    await until("newer row retired", () => JSON.stringify(registry.replacementHandoffs("installed").map((row) => row.handoffId)) === JSON.stringify(["old"]))

    oldUnreadable = false
    await continued
    expect(calls).toEqual(["shared:continue_after_replacement:new", "shared:continue_after_replacement:old"])
    expect(registry.replacementHandoffs("installed")).toEqual([])
    expect(held.count).toBe(0)
  })

  test("checking a live pid that serves no named project neither waits nor re-creates a deleted project", async () => {
    const { root, registry, project } = account()
    const kept = project("kept")
    const deleted = join(root, "deleted")
    // A live pid keeps the check reading every root the row names.
    await registry.recordReplacementHandoff("installed", { handoffId: "h1", requestedAt: 1, predecessorPid: process.ppid, projectRoots: [kept, deleted], phoneAwakeRoots: [] })
    const calls: string[] = []
    const held = { count: 0 }
    const projects = new Map([[kept, openedProject(calls, "kept")]])
    const handoffs = createReplacementHandoffs({ lane: "installed", ...noPhone, registry, openProjects: () => new Map(), open: opener(projects, held) })

    const started = Date.now()
    await handoffs.continueAll()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(existsSync(deleted)).toBe(false)
    expect(calls).toEqual(["kept:continue_after_replacement:h1"])
    expect(registry.replacementHandoffs("installed")).toEqual([])
  })

  test("the successor keeps waiting past the planned predecessor's bound and reads late joins after release", async () => {
    const { registry, project } = account()
    const named = project("named")
    const late = project("late")
    // The predecessor's serving holder, as its claim writes it, for a live
    // pid that this test must not end.
    mkdirSync(join(named, ".flywheel"))
    const holder = join(named, ".flywheel", `project-serving.installed.lock.shared.${randomUUID()}`)
    writeFileSync(holder, JSON.stringify({ pid: process.ppid, owner: "previous" }))
    await registry.recordReplacementHandoff("installed", { handoffId: "h1", requestedAt: 1, predecessorPid: process.ppid, projectRoots: [named], phoneAwakeRoots: [] })
    const calls: string[] = []
    const held = { count: 0 }
    const projects = new Map([[named, openedProject(calls, "named")], [late, openedProject(calls, "late")]])
    const retry = Promise.withResolvers<void>()
    let namedReady = false
    using handoffs = disposableHandoffs(createReplacementHandoffs({
      lane: "installed", ...noPhone, registry, openProjects: () => new Map(),
      open: opener(projects, held, (root) => root === named && !namedReady),
      predecessorBoundMs: 5, retryDelayMs: () => { retry.resolve(); return 2 },
    }))
    // The spy calls through, so the liveness reads still ask the kernel.
    using kill = spyOn(process, "kill")
    const continued = handoffs.continueAll()
    await Promise.race([retry.promise, continued])
    expect(calls).toEqual([])
    expect(registry.replacementHandoffs("installed")).toHaveLength(1)
    await registry.recordReplacementHandoff("installed", {
      handoffId: "h1", requestedAt: 1, predecessorPid: process.ppid, projectRoots: [named, late], phoneAwakeRoots: [],
    })
    unlinkSync(holder)
    await until("late project continued independently", () => calls.includes("late:continue_after_replacement:h1"))
    namedReady = true
    await continued
    expect(kill.mock.calls.map((call) => call[1]).filter((signal) => signal !== 0)).toEqual([])
    expect(calls.toSorted()).toEqual(["late:continue_after_replacement:h1", "named:continue_after_replacement:h1"])
  })
})
