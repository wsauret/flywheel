import { expect, test } from "bun:test"
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { accountEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createAccountProjectRegistry } from "../../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { knownProjects } from "../../../../../../src/orchestration/app-service/account/known/known-projects.js"
import { accountAt, temporaryDirectories } from "../../../../../helpers/directories.js"

const temporary = temporaryDirectories()

function account() {
  const accountHome = realpathSync(temporary("fw-known-projects-"))
  return { accountHome, userDataRoot: join(accountHome, ".flywheel") }
}

test("lists the known projects, the last used first, without a missing folder or the account home", async () => {
  const { accountHome, userDataRoot } = account()
  const app = join(accountHome, "app")
  const later = join(accountHome, "later")
  const forgotten = join(accountHome, "forgotten")
  const file = join(accountHome, "file")
  for (const folder of [app, later, forgotten]) mkdirSync(folder)
  const gone = join(accountHome, "gone")
  const expected = [{ root: later, label: "later" }, { root: app, label: "app" }]
  const registry = createAccountProjectRegistry(accountAt(userDataRoot))
  try {
    registry.record({ projectRoot: later, label: "later", lastAttachedAt: 2 })
    registry.record({ projectRoot: app, label: "app", lastAttachedAt: 1 })
    for (const folder of [gone, file]) {
      mkdirSync(folder)
      registry.record({ projectRoot: folder, label: "gone", lastAttachedAt: 3 })
      rmSync(folder, { recursive: true })
    }
    writeFileSync(file, "")
    registry.forget(registry.record({ projectRoot: forgotten, label: "forgotten", lastAttachedAt: 5 }).id)
    registry.record({ projectRoot: accountHome, label: "home", lastAttachedAt: 6 })
    expect(knownProjects({ accountHome, userDataRoot }, "dev")).toEqual([])
    // A running service holds the store open.
    expect(knownProjects({ accountHome, userDataRoot }).map(({ root, label }) => ({ root, label }))).toEqual(expected)
  } finally {
    await registry.dispose()
  }
  expect(knownProjects({ accountHome, userDataRoot }).map(({ root, label }) => ({ root, label }))).toEqual(expected)

  // The last used project stays the first one after a rename in place, before anything opened it.
  renameSync(later, join(accountHome, "newer"))
  expect(knownProjects({ accountHome, userDataRoot })[0]).toMatchObject({ root: join(accountHome, "newer"), label: "newer" })
})

test("an account with no store knows no project, and asking makes no store", () => {
  const { accountHome, userDataRoot } = account()
  expect(knownProjects({ accountHome, userDataRoot })).toEqual([])
  expect(existsSync(userDataRoot)).toBe(false)
})

test("a store that cannot be read throws the reason", () => {
  const { accountHome, userDataRoot } = account()
  const store = accountEventStoreDbFile(userDataRoot)
  mkdirSync(dirname(store), { recursive: true })
  writeFileSync(store, "not a database, and long enough to have a header".repeat(20))
  expect(() => knownProjects({ accountHome, userDataRoot })).toThrow("file is not a database")
})
