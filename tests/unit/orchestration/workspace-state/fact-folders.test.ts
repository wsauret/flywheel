import { describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { join, sep } from "node:path"

import { accountProjectDirectories, canonicalDirectory } from "../../../../src/infra/platform/files/directory-authorities.js"
import { openProject, recordedProjects } from "../../../../src/infra/projects/project-records.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { relocateFactFolders } from "../../../../src/orchestration/workspace-state/fact-folders.js"
import { prepareWorkspaceState, readWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import type { StartupReached } from "../../../../src/protocol/runtime/startup-steps.js"
import { accountAt, projectFolders, temporaryDirectories } from "../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

/** One account and its project `app`, which holds a chat at its root, one in a
 *  folder below it, and one in a folder outside it. */
async function projectWithChats() {
  const top = canonicalDirectory(temporaryDirectory("flywheel-fact-folders-"), "test directory")
  const at = (name: string): string => join(top, name)
  const directories = (name: string) => accountProjectDirectories(accountAt(at("account")), at(name))
  fs.mkdirSync(join(at("app"), "packages"), { recursive: true })
  fs.mkdirSync(at("app-other"))
  openProject(directories("app").userDataRoot, directories("app").projectRoot)
  const { dbFile, generation } = prepareWorkspaceState(directories("app"))
  const store = createSqliteEventStore(dbFile)
  try {
    for (const executionCwd of [at("app"), join(at("app"), "packages"), at("app-other")]) {
      await createSessionManager({ ...projectFolders(at("app")), executionCwd, store }).createChat({ name: "Chat" })
    }
  } finally {
    store.close()
    generation.release()
  }
  return {
    at,
    directories,
    account: at("account"),
    move: (from: string, to: string) => { fs.renameSync(at(from), at(to)) },
    open(name: string, onStartupStep?: (reached: StartupReached) => void) {
      openProject(directories(name).userDataRoot, directories(name).projectRoot)
      return prepareWorkspaceState(directories(name), onStartupStep)
    },
  }
}

const dbFileOf = (root: string): string => join(root, ".flywheel", "flywheel.sqlite")

/** What a store whose data folder is in the project's folder says of its folders. */
const namedAt = (root: string) => [{ root, data: join(root, ".flywheel") }]

function read(root: string) {
  const db = new Database(dbFileOf(root), { readonly: true })
  try {
    const payloads = (type: string) => db.query<{ payload: string }, [string]>("select payload from event where type = ? order by position").all(type).map(({ payload }) => JSON.parse(payload))
    return {
      folders: payloads("session.created").map(({ executionCwd }) => executionCwd),
      moves: payloads("workspace.facts.migrated").filter(({ migrationId }) => migrationId === "cloned-project-folders").length,
      named: db.query<{ root: string; data: string }, []>("select root, data from project_root").all(),
    }
  } finally {
    db.close()
  }
}

describe("the recorded folders of a project whose folder moved", () => {
  it("follow a rename once, with the root that the store names, and the next open moves nothing", async () => {
    const project = await projectWithChats()
    project.move("app", "renamed")
    const steps: StartupReached[] = []

    project.open("renamed", (reached) => { steps.push(reached) }).generation.release()

    const renamed = project.at("renamed")
    const once = { folders: [renamed, join(renamed, "packages"), project.at("app-other")], moves: 1, named: namedAt(renamed) }
    expect(read(renamed)).toEqual(once)
    expect(steps).toContainEqual({ step: "stored-facts", pass: { label: "folders of a moved project", step: 1, total: 1 } })
    steps.length = 0
    project.open("renamed", (reached) => { steps.push(reached) }).generation.release()
    expect(read(renamed)).toEqual(once)
    expect(steps).toEqual([])
    expect(recordedProjects(project.account).map(({ root }) => root)).toEqual([renamed])
  })

  it("come from where the store says, after several moves that nothing opened, and after a move that was cut", async () => {
    const project = await projectWithChats()
    project.move("app", "second")
    project.move("second", "third")
    // The cut comes after the facts changed and before the root is named.
    using db = new Database(dbFileOf(project.at("third")))
    db.exec("create trigger cut before insert on project_root begin select raise(abort, 'cut'); end")
    expect(() => project.open("third")).toThrow("cut")
    expect(read(project.at("third"))).toMatchObject({ folders: [project.at("app"), join(project.at("app"), "packages"), project.at("app-other")], moves: 0, named: namedAt(project.at("app")) })
    db.exec("drop trigger cut")

    project.open("third").generation.release()

    expect(read(project.at("third"))).toMatchObject({ folders: [project.at("third"), join(project.at("third"), "packages"), project.at("app-other")], moves: 1 })
  })

  it("come from the first path of a project whose store names no root, also when no list of v0.1.7 had the project", async () => {
    const project = await projectWithChats()
    {
      using db = new Database(dbFileOf(project.at("app")))
      db.exec("drop table project_root")
    }
    project.move("app", "renamed")

    project.open("renamed").generation.release()

    expect(read(project.at("renamed")).folders).toEqual([project.at("renamed"), join(project.at("renamed"), "packages"), project.at("app-other")])
  })

  it("come from the place that a copy for another computer was made for", async () => {
    const project = await projectWithChats()
    fs.cpSync(project.at("app"), project.at("staged"), { recursive: true })
    relocateFactFolders(dbFileOf(project.at("staged")), (folder) =>
      folder === project.at("app") || folder.startsWith(project.at("app") + sep) ? folder.replace(project.at("app"), project.at("received")) : undefined)
    expect(read(project.at("staged")).named).toEqual(namedAt(project.at("received")))
    project.move("staged", "renamed")

    project.open("renamed").generation.release()

    expect(read(project.at("renamed"))).toMatchObject({ folders: [project.at("renamed"), join(project.at("renamed"), "packages"), project.at("app-other")], named: namedAt(project.at("renamed")) })
  })

  it("wait while another process has the store open, and follow at the next open that has it alone", async () => {
    const project = await projectWithChats()
    const app = { folders: [project.at("app"), join(project.at("app"), "packages"), project.at("app-other")], moves: 0, named: namedAt(project.at("app")) }
    project.move("app", "renamed")

    // A command that only reads opens the renamed project first, and it leaves the folders as they are.
    await readWorkspaceState(project.directories("renamed"), async () => {
      project.open("renamed").generation.release()
      expect(read(project.at("renamed"))).toEqual(app)
    })
    project.open("renamed").generation.release()

    expect(read(project.at("renamed"))).toEqual({ folders: [project.at("renamed"), join(project.at("renamed"), "packages"), project.at("app-other")], moves: 1, named: namedAt(project.at("renamed")) })
  })

  it("of a copy name the copy, and those of the first folder stay", async () => {
    const project = await projectWithChats()
    fs.cpSync(project.at("app"), project.at("copy"), { recursive: true })

    project.open("copy").generation.release()

    expect(read(project.at("copy")).folders).toEqual([project.at("copy"), join(project.at("copy"), "packages"), project.at("app-other")])
    expect(read(project.at("app"))).toMatchObject({ folders: [project.at("app"), join(project.at("app"), "packages"), project.at("app-other")], moves: 0 })
    expect(recordedProjects(project.account)).toHaveLength(2)
  })
})
