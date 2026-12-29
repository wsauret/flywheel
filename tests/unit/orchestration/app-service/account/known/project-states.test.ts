import { describe, expect, test } from "bun:test"
import type { ProjectSlot } from "../../../../../../src/orchestration/app-service/account/account-service.js"
import { createProjectStates } from "../../../../../../src/orchestration/app-service/account/known/project-states.js"
import { ProjectHeldError } from "../../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import type { ProjectId } from "../../../../../../src/infra/projects/project-records.js"
import type { ProjectHolder } from "../../../../../../src/protocol/runtime/project-holder.js"
import { ServeStartupFailure } from "../../../../../../src/protocol/runtime/serve-handshake.js"
import { projectAt, projectFolders } from "../../../../../helpers/directories.js"

interface Runtime { dispose(): Promise<void> }
const runtime: Runtime = { dispose: async () => {} }
const record = { id: projectAt("alpha-1"), projectRoot: "/work/alpha", label: "alpha", lastAttachedAt: 7, address: { name: "/work/alpha", port: 41_001 } }

function owner(options: { readonly known?: readonly typeof record[]; readonly holderOf?: (projectRoot: string) => ProjectHolder | undefined } = {}) {
  let slot: ProjectSlot<Runtime> | undefined
  let known = options.known ?? [record]
  const forgotten: ProjectId[] = []
  const slotWatchers = new Set<(id: ProjectId, project: ProjectSlot<Runtime> | undefined) => void>()
  const registryWatchers = new Set<(id: ProjectId) => void>()
  const states = createProjectStates({
    service: () => ({ project: () => slot, watch(listener) { slotWatchers.add(listener); return () => { slotWatchers.delete(listener) } } }),
    registry: {
      list: () => known,
      read: (id) => known.find((project) => project.id === id),
      folders: () => projectFolders(record.projectRoot),
      setProjectColor: () => { throw new Error("unexpected color change") },
      forget: (id) => { known = known.filter((project) => project.id !== id) },
      watch(listener) { registryWatchers.add(listener); return () => { registryWatchers.delete(listener) } },
    },
    forgotten: (id) => { forgotten.push(id) },
    holderOf: options.holderOf,
  })
  return {
    states, forgotten,
    setSlot(next: ProjectSlot<Runtime> | undefined) {
      slot = next
      for (const watcher of slotWatchers) watcher(record.id, next)
    },
    registryChanged() { for (const watcher of registryWatchers) watcher(record.id) },
  }
}

describe("the states of the known projects", () => {
  test("a slot decides the state of a project that this service holds, and only a closed one asks for a holder", async () => {
    const f = owner()
    let asked = 0
    const holderOf = (by?: ProjectHolder) => () => { asked += 1; return by }
    const state = (by?: ProjectHolder) => f.states.read(record.id, holderOf(by))?.state
    expect(f.states.list(holderOf())).toEqual([{ id: record.id, projectRoot: "/work/alpha", label: "alpha", lastUsedAt: 7, state: { kind: "asleep" } }])
    expect(state("headless")).toEqual({ kind: "held", by: "headless" })
    asked = 0
    f.setSlot({ state: "opening", opening: Promise.resolve(runtime) })
    expect(state("dev")).toEqual({ kind: "starting" })
    f.setSlot({ state: "open", runtime })
    expect(state("dev")).toEqual({ kind: "open" })
    f.setSlot({ state: "closing", closing: Promise.resolve() })
    expect(state("dev")).toEqual({ kind: "closing" })
    f.setSlot({ state: "failed", error: new Error("could not start") })
    expect(state("dev")).toEqual({ kind: "failed", error: "could not start" })
    f.setSlot({ state: "opening", opening: Promise.resolve(runtime), refused: new Error("could not start") })
    expect(state("dev")).toEqual({ kind: "starting", error: "could not start" })
    expect(asked).toBe(0)
  })

  test("an open that another process refused shows that holder while it lives, and nothing once it is gone", () => {
    const f = owner()
    f.setSlot({ state: "failed", error: new ProjectHeldError("/work/alpha is open in the dev lane (pid 1)") })
    expect(f.states.read(record.id, () => "dev")?.state).toEqual({ kind: "held", by: "dev" })
    expect(f.states.read(record.id, () => undefined)?.state).toEqual({ kind: "asleep" })
    f.setSlot({ state: "opening", opening: Promise.resolve(runtime), refused: new ProjectHeldError("/work/alpha is open in the dev lane (pid 1)") })
    expect(f.states.read(record.id, () => "dev")?.state).toEqual({ kind: "starting" })
  })

  test.each([
    { by: "another-system", running: false },
    { by: "running-on-another-system", running: true },
  ] as const)("a project that another system refused stays held ($by) through each open that a client tries again, cannot be removed, and is asleep once that holder is gone", async ({ by, running }) => {
    let holder: ProjectHolder | undefined = by
    const f = owner({ holderOf: () => holder })
    const refused = new ServeStartupFailure("open elsewhere", { kind: "open-on-another-system", since: 1, running })
    const held = { kind: "held", by } as const
    expect(f.states.read(record.id)?.state).toEqual(held)
    f.setSlot({ state: "failed", error: refused })
    expect(f.states.read(record.id)?.state).toEqual(held)
    f.setSlot({ state: "opening", opening: Promise.resolve(runtime), refused })
    expect(f.states.read(record.id)?.state).toEqual(held)
    f.setSlot({ state: "failed", error: refused })
    expect(f.states.forget("alpha-1")).toBe("in-use")
    holder = undefined
    expect(f.states.read(record.id)?.state).toEqual({ kind: "asleep" })
    f.setSlot({ state: "opening", opening: Promise.resolve(runtime), refused })
    expect(f.states.read(record.id)?.state).toEqual({ kind: "starting" })
  })

  test("a project whose holder cannot be read shows by its slot, leaves the others listed, and can be removed", async () => {
    const f = owner({
      known: [record, { ...record, id: projectAt("beta-1"), projectRoot: "/work/beta", label: "beta" }],
      holderOf(projectRoot) {
        if (projectRoot === record.projectRoot) throw new Error("ENOTDIR: a link holds part of its path")
        return "headless"
      },
    })
    expect(f.states.list().map(({ id, state }) => ({ id, state }))).toEqual([
      { id: record.id, state: { kind: "asleep" } },
      { id: projectAt("beta-1"), state: { kind: "held", by: "headless" } },
    ])
    expect(f.states.forget("alpha-1")).toBe("removed")
  })

  test("an earlier failure to open does not let a project leave while another process has it open", async () => {
    let holder: ProjectHolder | undefined = "installed"
    const f = owner({ holderOf: () => holder })
    f.setSlot({ state: "failed", error: new Error("could not start") })
    expect(f.states.forget("alpha-1")).toBe("in-use")
    expect(f.forgotten).toEqual([])
    expect(f.states.read(record.id)?.state).toEqual({ kind: "failed", error: "could not start" })
    holder = undefined
    expect(f.states.forget("alpha-1")).toBe("removed")
  })

  test("forgets a project that nothing uses, and names an unknown one and one in use", async () => {
    const f = owner()
    expect(f.states.forget("missing")).toBe("unknown")
    f.setSlot({ state: "open", runtime })
    expect(f.states.forget("alpha-1")).toBe("in-use")
    f.setSlot({ state: "failed", error: new Error("close failed"), runtime })
    expect(f.states.forget("alpha-1")).toBe("in-use")
    expect(f.forgotten).toEqual([])
    f.setSlot({ state: "failed", error: new Error("could not start") })
    expect(f.states.forget("alpha-1")).toBe("removed")
    expect(f.forgotten).toEqual([record.id])
    expect(f.states.list()).toEqual([])
  })

  test("tells a listener which project moved or was recorded anew, until it stops", () => {
    const f = owner()
    const heard: ProjectId[] = []
    const stop = f.states.watch((id) => { heard.push(id) })
    f.setSlot({ state: "opening", opening: Promise.resolve(runtime) })
    f.registryChanged()
    stop()
    f.setSlot(undefined)
    f.registryChanged()
    expect(heard).toEqual([record.id, record.id])
  })
})
