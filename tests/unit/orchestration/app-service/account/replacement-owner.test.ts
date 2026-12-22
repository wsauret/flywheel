import { describe, expect, test } from "bun:test"
import { createReplacementOwner, type ReplacementTrigger } from "../../../../../src/orchestration/app-service/account/replacement-owner.js"
import { createMutationAdmission } from "../../../../../src/orchestration/app-service/mutations/mutation-admission.js"
import { createReplacementReport, type ReplacementBlocker, type ReplacementState } from "../../../../../src/orchestration/app-service/executor/replacement-blockers.js"

const A: ReplacementBlocker = { projectRoot: "/a", projectLabel: "a", reason: "recovery" }
const B: ReplacementBlocker = { projectRoot: "/b", projectLabel: "b", reason: "call" }
const NEWER: ReplacementTrigger = { kind: "newer build installed", ownBuild: "a".repeat(64), installedBuild: "b".repeat(64) }
const DRAINING: ReplacementState = { kind: "draining" }

function harness() {
  const projects = new Map<string, ReplacementBlocker[]>([["/a", [A]], ["/b", [B]]])
  let reads = 0
  let retirements = 0
  const published: ReplacementState[] = []
  const owner = createReplacementOwner({
    blockers: async () => { reads += 1; return [...projects.values()].flat() },
    retire: () => { retirements += 1 },
    repollMs: 5,
  })
  owner.subscribe((state) => published.push(state))
  return { owner, projects, published, reads: () => reads, retirements: () => retirements }
}

describe("replacement owner", () => {
  test("a request publishes only delaying blocker changes and drains once when the last blocker clears", async () => {
    const { owner, projects, published, retirements } = harness()
    try {
      expect(owner.state).toEqual({ kind: "none" })
      expect(await owner.request(NEWER)).toBe("busy")
      expect(owner.state).toEqual({ kind: "requested", blockers: [A, B] })
      expect(published).toEqual([{ kind: "requested", blockers: [A, B] }])

      owner.refresh()
      await Bun.sleep(1)
      expect(published).toHaveLength(1)

      projects.set("/b", [{ projectRoot: "/b", projectLabel: "b", sessionId: "b-9", reason: "turn" }])
      owner.refresh()
      await Bun.sleep(1)
      expect(published).toHaveLength(2)
      expect(owner.state).toEqual({ kind: "requested", blockers: [A] })

      projects.set("/a", [])
      owner.refresh()
      await Bun.sleep(1)
      expect(owner.state).toEqual(DRAINING)
      expect(published.at(-1)).toEqual(DRAINING)
      expect(retirements()).toBe(1)
      owner.refresh()
      expect(await owner.request(NEWER)).toBe("retiring")
      expect(owner.state).toEqual(DRAINING)
      expect(retirements()).toBe(1)
    } finally {
      owner.dispose()
    }
  })

  test("the repoll asks again on its own while requested and stops once the drain begins", async () => {
    const { owner, projects, reads, retirements } = harness()
    try {
      await owner.request(NEWER)
      const after = reads()
      await Bun.sleep(12)
      expect(reads()).toBeGreaterThan(after)
      projects.clear()
      await Bun.sleep(12)
      expect(owner.state).toEqual(DRAINING)
      const settled = reads()
      await Bun.sleep(12)
      expect(reads()).toBe(settled)
      expect(retirements()).toBe(1)
    } finally {
      owner.dispose()
    }
  })

  test("running turns, questions, children, and shell commands do not delay the drain or its answer before the stop", async () => {
    const { owner, projects, published, retirements } = harness()
    projects.set("/a", [
      { projectRoot: "/a", projectLabel: "a", sessionId: "a-1", reason: "turn" },
      { projectRoot: "/a", projectLabel: "a", sessionId: "a-2", reason: "question" },
    ])
    projects.set("/b", [
      { projectRoot: "/b", projectLabel: "b", sessionId: "b-1", reason: "subagent" },
      { projectRoot: "/b", projectLabel: "b", sessionId: "b-2", reason: "shell" },
    ])
    const begun = Promise.withResolvers<void>()
    const flushed = Promise.withResolvers<void>()
    const requested = owner.request(NEWER, async () => { begun.resolve(); await flushed.promise })
    try {
      await begun.promise
      expect(published).toEqual([DRAINING])
      expect(await owner.request(NEWER)).toBe("retiring")
      expect(retirements()).toBe(0)
      flushed.resolve()
      expect(await requested).toBe("retiring")
      expect(retirements()).toBe(1)
      expect(published).toEqual([DRAINING])
    } finally {
      flushed.resolve()
      await requested
      owner.dispose()
    }
  })

  test("a read that fails leaves the state as it was and the request answers busy", async () => {
    let fail = true
    let retirements = 0
    const owner = createReplacementOwner({
      blockers: async () => { if (fail) throw new Error("project did not answer"); return [] },
      retire: () => { retirements += 1 },
      repollMs: 5,
    })
    try {
      expect(await owner.request(NEWER)).toBe("busy")
      expect(owner.state).toEqual({ kind: "none" })
      fail = false
      expect(await owner.request(NEWER)).toBe("retiring")
      expect(retirements).toBe(1)
    } finally {
      owner.dispose()
    }
  })

  // Deleting an open project makes its store unreadable, but its live executor
  // can still report calls that must return before a replacement.
  test("a project whose store cannot be read holds the request only while a call is in flight", async () => {
    const unreadable = async (): Promise<never> => { throw new Error("disk I/O error") }
    const admission = createMutationAdmission()
    const report = createReplacementReport({
      projectRoot: "/work/gone", projectLabel: undefined, listActive: unreadable, listForIds: unreadable,
      runningChildren: () => [], runningWorkflows: () => [], keptSessions: () => [], continuing: () => false, onDraining: () => {},
      sessionStore: { allIds: () => [], get: () => undefined }, client: { query: unreadable, admission },
    })
    const retired = Promise.withResolvers<void>()
    const owner = createReplacementOwner({ blockers: () => report.blockers(), retire: retired.resolve, repollMs: 5 })
    owner.subscribe((state) => { report.set(state) })
    report.onChange(owner.refresh)
    const released = Promise.withResolvers<void>()
    const call = admission.admit(() => released.promise)
    try {
      expect(await owner.request(NEWER)).toBe("busy")
      expect(owner.state).toEqual({ kind: "requested", blockers: [{ projectRoot: "/work/gone", projectLabel: "gone", reason: "call" }] })
      released.resolve()
      await call
      await retired.promise
      expect(owner.state).toEqual(DRAINING)
    } finally {
      released.resolve()
      await call
      owner.dispose()
      report.stop()
    }
  })
})
