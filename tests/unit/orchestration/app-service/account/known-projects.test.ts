import { expect, test } from "bun:test"
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { accountEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { knownProjects } from "../../../../../src/orchestration/app-service/account/known-projects.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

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
  writeFileSync(file, "")
  const expected = [{ root: later, label: "later" }, { root: app, label: "app" }]
  const registry = createAccountProjectRegistry({ userDataRoot })
  try {
    await registry.record({ projectRoot: later, label: "later", lastAttachedAt: 2 })
    await registry.record({ projectRoot: app, label: "app", lastAttachedAt: 1 })
    await registry.record({ projectRoot: join(accountHome, "gone"), label: "gone", lastAttachedAt: 3 })
    await registry.record({ projectRoot: file, label: "file", lastAttachedAt: 4 })
    await registry.record({ projectRoot: forgotten, label: "forgotten", lastAttachedAt: 5 })
    await registry.forget(forgotten)
    await registry.record({ projectRoot: accountHome, label: "home", lastAttachedAt: 6 })
    // A running service holds the store open.
    expect(knownProjects({ accountHome, userDataRoot })).toEqual(expected)
  } finally {
    await registry.dispose()
  }
  expect(knownProjects({ accountHome, userDataRoot })).toEqual(expected)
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
