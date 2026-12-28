import assert from "node:assert/strict"
import { join, resolve } from "node:path"
import { describe, test } from "node:test"

import { isContainedPath, namesScratchFile, resolveContainedPath, resolveScratchPath } from "./contained-path.js"

const FIXTURES = resolve("contained-path-fixtures")
const BASE = join(FIXTURES, "project")

describe("path containment", () => {
  test("allows traversal that stays inside", () => {
    assert.equal(isContainedPath(BASE, "src/../src/a.ts"), true)
    assert.equal(resolveContainedPath(BASE, "src/../src/a.ts"), join(BASE, "src", "a.ts"))
  })

  test("refuses traversal into a sibling that shares the base prefix", () => {
    assert.equal(isContainedPath(BASE, "./x/../../project-secrets/key.pem"), false)
    assert.equal(resolveContainedPath(BASE, "./x/../../project-secrets/key.pem"), undefined)
  })

  test("refuses an absolute sibling path instead of reinterpreting it as relative", () => {
    assert.equal(resolveContainedPath(BASE, join(FIXTURES, "project-secrets", "key.pem")), undefined)
  })

  test("accepts an absolute path that is already inside the base", () => {
    assert.equal(resolveContainedPath(BASE, join(BASE, "src", "a.ts")), join(BASE, "src", "a.ts"))
  })

  test("treats the base itself as contained", () => {
    assert.equal(resolveContainedPath(BASE, "."), BASE)
  })

  test("refuses an empty path and one carrying a NUL byte", () => {
    assert.equal(resolveContainedPath(BASE, ""), undefined)
    // A NUL truncates at the syscall boundary, so the name does not mean here
    // what it will mean there.
    assert.equal(resolveContainedPath(BASE, "src/a.ts\0.png"), undefined)
  })
})

describe("scratch files of a project's sessions", () => {
  const renamedFrom = join(FIXTURES, "before", ".flywheel")
  const project = { directory: join(FIXTURES, ".flywheel", "projects", "app"), former: [join(BASE, ".flywheel"), renamedFrom] }
  const scratch = join(project.directory, "sessions", "one", "scratch")

  test("a file that is gone keeps the name that says where it was", () => {
    assert.equal(resolveScratchPath(project, join(scratch, "a", "plan.md")), join(scratch, "a", "plan.md"))
    for (const former of project.former) assert.equal(resolveScratchPath(project, join(former, "sessions", "one", "scratch", "plan.md")), join(scratch, "plan.md"))
  })

  test("knows by the name alone which path can be one", () => {
    for (const folder of [project.directory, ...project.former]) assert.equal(namesScratchFile(join(folder, "sessions", "one", "scratch", "a", "plan.md")), true, folder)
    for (const path of [join(BASE, "src", "gone.ts"), join(BASE, "sessions", "one", "scratch", "gone.ts"), join(project.directory, "settings.toml"), scratch]) assert.equal(namesScratchFile(path), false, path)
  })

  test("refuses every place that only looks like a scratch folder", () => {
    for (const path of [
      scratch, `${scratch}-other/plan.md`, `${scratch}/../owner.pid`, join(project.directory, "sessions", "scratch", "plan.md"),
      join(project.directory, "memory", "sessions", "one", "scratch", "plan.md"), join(`${project.directory}-2`, "sessions", "one", "scratch", "plan.md"), `${scratch}/plan.md\0.png`,
    ]) assert.equal(resolveScratchPath(project, path), undefined, path)
  })
})
