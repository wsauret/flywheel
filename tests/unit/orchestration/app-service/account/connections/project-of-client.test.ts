import { describe, expect, it } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"

import { canonicalDirectory } from "../../../../../../src/infra/platform/files/directory-authorities.js"
import { ProjectFolderGoneError, projectsDir } from "../../../../../../src/infra/projects/project-records.js"
import { createAccountProjectRegistry } from "../../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { projectOfClient, projectOfLook } from "../../../../../../src/orchestration/app-service/account/connections/project-of-client.js"
import { startRefusalOf } from "../../../../../../src/protocol/runtime/serve-handshake.js"
import { accountAt, removeForAnother, temporaryDirectories } from "../../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

/** A client that has the project of the folder `app` open and attaches again. */
function client() {
  const top = canonicalDirectory(temporaryDirectory("flywheel-project-of-client-"), "test directory")
  const root = join(top, "app")
  mkdirSync(root)
  const directories = accountAt(join(top, "account"))
  const registry = createAccountProjectRegistry(directories)
  const project = registry.open(root).id
  return {
    top, root, registry, project, userDataRoot: directories.userDataRoot,
    attach: () => projectOfClient(directories.userDataRoot, registry, { projectRoot: root, project }),
    /** What the next attach fails with. */
    failure(): Error {
      try { this.attach() } catch (error) { if (error instanceof Error) return error }
      throw new Error("the attach did not fail")
    },
    [Symbol.asyncDispose]: () => registry.dispose(),
  }
}

describe("the project that a client has open", () => {
  it("is refused with its new path once its folder has another name", async () => {
    await using f = client()
    expect(f.attach()).toBe(f.project)
    renameSync(f.root, join(f.top, "renamed"))
    expect(startRefusalOf(f.failure())).toEqual({ kind: "project-moved", projectRoot: join(f.top, "renamed") })
  })

  it("fails without a refusal while its folder is only absent, so that the client asks again until the folder is back", async () => {
    await using f = client()
    const away = join(f.top, "elsewhere", "app")
    mkdirSync(join(f.top, "elsewhere"))
    renameSync(f.root, away)
    const failure = f.failure()
    expect(failure).toBeInstanceOf(ProjectFolderGoneError)
    expect(startRefusalOf(failure)).toBeUndefined()
    renameSync(away, f.root)
    expect(f.attach()).toBe(f.project)
  })

  it("is refused once its folder is gone and another project has the path, and keeps its entry", async () => {
    await using f = client()
    removeForAnother(f.root)
    mkdirSync(f.root)
    const other = f.registry.open(f.root).id
    expect(other).not.toBe(f.project)
    expect(startRefusalOf(f.failure())).toEqual({ kind: "project-replaced" })
    expect(f.registry.ids().toSorted()).toEqual([f.project, other].toSorted())
  })
})

describe("a client that only looks at a project", () => {
  it("finds it by its folder or by both names, and gives a folder that is no project none", async () => {
    await using f = client()
    const look = (projectRoot: string, project?: string) => projectOfLook(f.userDataRoot, f.registry, { projectRoot, ...(project === undefined ? {} : { project }) })
    const entries = () => readdirSync(projectsDir(f.userDataRoot)).toSorted().map((name) => name === f.project ? [name, readFileSync(join(projectsDir(f.userDataRoot), name, "project.json"), "utf8")] : [name])
    const before = entries()
    mkdirSync(join(f.top, "new"))
    expect([look(f.root), look(f.root, f.project), look(join(f.top, "new")), look(join(f.top, "missing"))]).toEqual([f.project, f.project, undefined, undefined])
    expect(entries()).toEqual(before)
  })

  it("is refused as a client that uses it, once the folder is not that project any more", async () => {
    await using f = client()
    renameSync(f.root, join(f.top, "renamed"))
    let refusal: unknown
    try { projectOfLook(f.userDataRoot, f.registry, { projectRoot: f.root, project: f.project }) } catch (error) { refusal = startRefusalOf(error) }
    expect(refusal).toEqual({ kind: "project-moved", projectRoot: join(f.top, "renamed") })
    expect(projectOfLook(f.userDataRoot, f.registry, { projectRoot: join(f.top, "renamed"), project: f.project })).toBe(f.project)
  })
})
