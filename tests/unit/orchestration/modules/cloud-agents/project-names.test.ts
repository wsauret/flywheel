import { expect, test } from "bun:test"
import { join } from "node:path"
import { mkdirSync, renameSync } from "node:fs"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { createDirectoryNames } from "../../../../../src/orchestration/modules/cloud-agents/agents/directory-names.js"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createProjectNames } from "../../../../../src/orchestration/modules/cloud-agents/control/project-names.js"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories.js"

const directory = temporaryDirectories()

test("a project keeps its name through a rename, and a new project at its first path has another one", async () => {
  const top = directory("cloud-names-")
  const [first, renamed] = [join(top, "app"), join(top, "renamed")]
  mkdirSync(first)
  const registry = createAccountProjectRegistry(accountAt(join(top, "account")))
  try {
    const { nameOf, rootOf } = createProjectNames(registry)
    expect([nameOf(first), rootOf(first)]).toEqual([first, first])
    const { root } = registry.open(first)
    renameSync(first, renamed)
    registry.open(renamed)
    expect([nameOf(registry.open(renamed).root), rootOf(root)]).toEqual([root, registry.open(renamed).root])
    mkdirSync(first)
    const { id } = registry.open(first)
    expect<string>(nameOf(root)).toBe(id)
    expect(rootOf(id)).toBe(root)
    // Nobody can say where the folder is now, and its last path can be another project's.
    renameSync(renamed, join(directory("cloud-names-away-"), "app"))
    expect(rootOf(root)).toBeUndefined()
  } finally {
    await registry.dispose()
  }
})

test("a project that moved keeps its name before anything opened it there, and another folder at its first path does not get it", async () => {
  const [top, elsewhere] = [directory("cloud-names-"), directory("cloud-names-elsewhere-")]
  const [first, moved] = [join(top, "app"), join(elsewhere, "app")]
  mkdirSync(first)
  const registry = createAccountProjectRegistry(accountAt(join(top, "account")))
  try {
    registry.open(first)
    for (let index = 0; index < 5; index += 1) {
      const other = join(top, `other-${index}`)
      mkdirSync(other)
      registry.open(other)
    }
    renameSync(first, moved)
    mkdirSync(first)
    const looks: string[] = []
    const { nameOf, rootOf } = createProjectNames({ ...registry, find: (id) => { looks.push(id); return registry.find(id) } })
    expect(() => nameOf(first)).toThrow("Open Flywheel in this folder once")
    expect(looks).toHaveLength(1)
    expect([nameOf(moved), rootOf(first)]).toEqual([first, moved])
    // The first open gives the other folder a name of its own.
    const { id } = registry.open(first)
    expect<string>(nameOf(first)).toBe(id)
    // A question makes no entry.
    const unopened = join(top, "unopened")
    mkdirSync(unopened)
    expect([nameOf(unopened), registry.ids().length]).toEqual([unopened, 7])
  } finally {
    await registry.dispose()
  }
})

test("each directory of a moved project has a name that leads back to it alone", () => {
  const [first, now, entry] = [join("/work", "app"), join("/work", "renamed"), join("/account", "projects", "app")]
  const { nameOf, directoryOf } = createDirectoryNames({ root: now, data: entry }, first)
  // A linked worktree can stand at the first path, and one in the former data folder did not move with the data.
  const directories = [now, join(now, "side"), entry, join(entry, "worktrees", "a"), first, join(first, "side"), join(projectStateDir(now), "worktrees", "a"), join("/work", "beside")]
  const names = directories.map(nameOf)
  expect(names.map(directoryOf)).toEqual(directories)
  expect(new Set(names).size).toBe(directories.length)
  expect(names.slice(0, 2)).toEqual([first, join(first, "side")])
  expect(names.at(-1)).toBe(join("/work", "beside"))
})
