import { describe, expect, it } from "bun:test"
import { renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { changeProject, openProject, projectsDir, recordedProject, type ProjectId } from "../../../../../src/infra/projects/project-records"
import { createProjectStates } from "../../../../../src/orchestration/app-service/account/known/project-states"
import { projectRegistryFixtures, type Registry } from "./account-project-registry-fixture"

const { fixture, registry } = projectRegistryFixtures()

describe("account project colors", () => {
  it("backfills by newest lane use without listing a project in the other lane", () => {
    const { userDataRoot, firstProject, secondProject, folder } = fixture()
    const installed = registry(userDataRoot, () => 10)
    const first = installed.record({ projectRoot: firstProject, label: "first" })
    const second = installed.record({ projectRoot: secondProject, label: "second", lastAttachedAt: 20 })
    const dev = registry(userDataRoot, () => 30, "dev")
    dev.register(first.id)
    const third = dev.record({ projectRoot: folder("third"), label: "third", lastAttachedAt: 25 })
    for (const { id } of [first, second, third]) changeProject(userDataRoot, id, ({ colorSlot: _, ...record }) => record)

    const reopened = registry(userDataRoot)
    expect(reopened.read(first.id)).toMatchObject({ lastAttachedAt: 10, colorSlot: 0 })
    expect(reopened.read(second.id)?.colorSlot).toBe(2)
    expect(reopened.read(third.id)).toBeUndefined()
    expect(reopened.entry(third.id).colorSlot).toBe(1)
  })

  it("backfills uncolored records in last-use order, reserving colors already chosen", async () => {
    const { root, userDataRoot, firstProject, secondProject, folder } = fixture()
    const legacy = (projectRoot: string, lastAttachedAt: number, colorSlot?: number) => {
      const { id, ...record } = openProject(userDataRoot, projectRoot)
      writeFileSync(join(projectsDir(userDataRoot), id, "project.json"), JSON.stringify({ ...record, lastAttachedAt, colorSlot }))
      return id
    }
    const older = legacy(firstProject, 10)
    const newer = legacy(secondProject, 20)
    const chosen = legacy(folder("chosen"), 5, 0)
    const renamed = join(root, "renamed")
    renameSync(firstProject, renamed)
    expect(openProject(userDataRoot, renamed).id).toBe(older)
    const missing = folder("missing")
    const missingChosen = folder("missing-chosen")
    const restored = legacy(missing, 30)
    legacy(missingChosen, 40, 1)
    const away = join(secondProject, "away")
    renameSync(missing, away)
    rmSync(missingChosen, { recursive: true })
    const projects = registry(userDataRoot, () => 100_000)
    const slots = (owner: Registry) => [older, newer, chosen].map((id) => owner.read(id)?.colorSlot)
    expect(slots(projects)).toEqual([2, 1, 0])
    projects.recordUse(older)
    expect(projects.read(restored)).toBeUndefined()
    const heard: ProjectId[] = []
    projects.watch((id) => { heard.push(id) })
    renameSync(away, missing)
    expect(projects.list().some(({ id }) => id === restored)).toBeTrue()
    await Promise.resolve()
    expect(heard).toEqual([restored])
    expect(projects.read(restored)).toMatchObject({ colorSlot: 3, lastAttachedAt: 30 })
    expect(recordedProject(userDataRoot, restored)?.colorSlot).toBe(3)
    await projects.dispose()
    expect(slots(registry(userDataRoot))).toEqual([2, 1, 0])
  })

  it("assigns across two services before either watch catches up and reuses the oldest slot by its newest project", () => {
    const { userDataRoot, folder } = fixture()
    const here = registry(userDataRoot)
    const there = registry(userDataRoot, undefined, "dev")
    const add = (index: number) => (index % 2 === 0 ? here : there).record({ projectRoot: folder(`p${index}`), label: `p${index}`, lastAttachedAt: index })
    const projects = Array.from({ length: 14 }, (_, index) => add(index))
    expect(projects.map(({ colorSlot }) => colorSlot)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 1])
    there.record({ projectRoot: projects[2]!.projectRoot, label: "p2", lastAttachedAt: 100 })
    const shared = add(15)
    expect(shared.colorSlot).toBe(3)
    there.forget(projects[3]!.id)
    there.forget(shared.id)
    expect(add(14).colorSlot).toBe(3)
    const gone = projects[5]!
    const next = folder("next")
    rmSync(gone.projectRoot, { recursive: true })
    expect(here.record({ projectRoot: next, label: "next" }).colorSlot).toBe(5)
    expect(recordedProject(userDataRoot, gone.id)?.colorSlot).toBe(5)
  })

  it("changes the color of a held project without opening it, and rejects invalid, unknown and forgotten targets", () => {
    const { userDataRoot, firstProject } = fixture()
    const projects = registry(userDataRoot)
    const { id } = projects.record({ projectRoot: firstProject, label: "First", lastAttachedAt: 7 })
    const other = registry(userDataRoot)
    const dev = registry(userDataRoot, () => 12, "dev")
    expect(() => dev.setProjectColor(id, 8)).toThrow("project")
    dev.register(id)
    const states = createProjectStates({
      registry: projects, service: () => ({ project: () => undefined, watch: () => () => {} }),
      holderOf: () => "dev", forgotten() {},
    })
    const heard: ProjectId[] = []
    states.watch((changed) => { heard.push(changed) })
    expect(states.read(id)).toMatchObject({ colorSlot: 0, state: { kind: "held", by: "dev" } })
    for (const slot of [-1, 0.5, 12]) expect(() => states.setProjectColor(id, slot)).toThrow("color")
    expect(() => states.setProjectColor("missing", 0)).toThrow("project")
    states.setProjectColor(id, 11)
    expect(heard).toEqual([id])
    expect(states.list()[0]).toMatchObject({ colorSlot: 11, lastUsedAt: 7, state: { kind: "held", by: "dev" } })
    dev.reload([id])
    expect(dev.read(id)).toMatchObject({ colorSlot: 11, lastAttachedAt: 12 })
    other.recordUse(id)
    other.reload([id])
    expect(other.read(id)?.colorSlot).toBe(11)
    other.forget(id)
    expect(() => states.setProjectColor(id, 3)).toThrow("project")
    expect(recordedProject(userDataRoot, id)?.colorSlot).toBe(11)
    rmSync(firstProject, { recursive: true })
    expect(() => dev.setProjectColor(id, 4)).toThrow("project")
  })
})
