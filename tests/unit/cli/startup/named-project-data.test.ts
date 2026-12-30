import { describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { rootCliAction, type RootCliAction } from "../../../../src/cli/root-args.js"
import { selectRunProject } from "../../../../src/cli/startup/startup-directories.js"
import { madeNamedData } from "../../../../src/cli/startup/named-project-data.js"
import { foldersAt } from "../../../../src/infra/projects/project-place.js"
import { openProject, recordedProjects } from "../../../../src/infra/projects/project-records.js"
import { availabilityAuthorityDbFile } from "../../../../src/infra/platform/files/paths.js"
import { AVAILABILITY_PROTOCOL_VERSION, createAvailabilityAuthority } from "../../../../src/infra/providers/llm/access/availability-store.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { temporaryDirectories } from "../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

/** An account, a project that it knows, and a place for a named folder. */
function account() {
  const base = realpathSync(temporaryDirectory("flywheel-named-data-"))
  const project = join(base, "project")
  mkdirSync(join(base, "home"))
  mkdirSync(project)
  const entry = openProject(join(base, "home", ".flywheel"), project).id
  return { base, project, entry, userDataRoot: join(base, "home", ".flywheel") }
}

async function runAction(args: readonly string[]): Promise<Extract<RootCliAction, { kind: "run" }>> {
  const action = await rootCliAction(args)
  if (action.kind !== "run") throw new Error(`not a run: ${JSON.stringify(action)}`)
  return action
}

async function select(args: readonly string[], { base, project }: { readonly base: string; readonly project: string }, env: { [name: string]: string | undefined } = {}) {
  const run = { HOME: join(base, "home"), ...env }
  const selected = await selectRunProject(await runAction(args), {
    env: run,
    cwd: project,
    interactive: false,
    choose: async () => { throw new Error("a named folder asks nothing") },
    pairedMachines: async () => 0,
    lastUsedProject: async () => undefined,
    enterDirectory: () => {},
  })
  if ("kind" in selected) throw new Error("not a project of this machine")
  return { directories: selected.directories, env: run }
}

describe("a named folder for the data of a project", () => {
  test("a headless run keeps its data and its settings there, the option before the variable, and hands no process the variable", async () => {
    const known = account()
    const { base, project } = known
    const task = ["--headless", "--task", "go"]
    const byOption = await select([...task, "--project-data", join(base, "a")], known, { FLYWHEEL_PROJECT_DATA: join(base, "b") })
    expect(byOption.directories).toMatchObject({ projectRoot: project, stateDir: join(base, "a"), settingsDir: join(base, "a"), namesData: true })
    expect(byOption.env).not.toHaveProperty("FLYWHEEL_PROJECT_DATA")

    const byVariable = await select(task, known, { FLYWHEEL_PROJECT_DATA: "runs/b" })
    expect(byVariable.directories).toMatchObject({ stateDir: join(project, "runs", "b") })
    expect(byVariable.env).not.toHaveProperty("FLYWHEEL_PROJECT_DATA")
    expect(existsSync(join(project, "runs"))).toBe(false)

    const unnamed = await select(task, known, { FLYWHEEL_PROJECT_DATA: "" })
    expect(unnamed.directories).not.toHaveProperty("namesData")
    expect(unnamed.directories).toEqual((await select(task, known)).directories)
  })

  test("a session that hosts itself and each command that reads stored data take it", async () => {
    const known = account()
    const folder = join(known.base, "evidence")
    for (const args of [
      ["--headless", "--unattended"], ["--headless", "--disable-tool", "web"], ["events", "search"], ["events", "evidence", "--session", "a"], ["events", "maintain"],
      ["workflow", "verify", "a.workflow.yaml"], ["memory", "show"], ["skills", "list"], ["skills", "why", "a"], ["skills", "doctor"],
    ]) expect((await select([...args, `--project-data=${folder}`], known)).directories).toMatchObject({ stateDir: folder })
  })

  test("everything else refuses the option in one sentence", async () => {
    const known = account()
    for (const args of [[], ["--print-logs"], ["web"], ["sessions", "list"], ["--headless"], ["--headless", "--acp"], ["--remote"], ["mcp", "list"], ["auth", "status"], ["serve"], ["update"], ["kill"], ["workflow", "reducers"]]) {
      await expect(select([...args, "--project-data", known.base], known)).rejects.toThrow(/^--project-data names the data folder of a headless run/)
    }
  })

  test("the variable stops what would show other data, and no command that reads none", async () => {
    const known = account()
    const env = { FLYWHEEL_PROJECT_DATA: known.base }
    for (const args of [[], ["web"], ["sessions", "list"], ["--headless"]]) await expect(select(args, known, env)).rejects.toThrow(/^FLYWHEEL_PROJECT_DATA names the data folder/)
    for (const args of [["auth", "status"], ["serve"], ["update"]]) {
      const ran = await select(args, known, env)
      expect(ran.directories).not.toHaveProperty("namesData")
      expect(ran.env).not.toHaveProperty("FLYWHEEL_PROJECT_DATA")
    }
  })

  test("a run without a project root asks no record which project it is in or where its folders were, however many there are", async () => {
    const { base, project, userDataRoot } = account()
    for (let index = 0; index < 5; index += 1) {
      const other = join(base, `other-${index}`)
      mkdirSync(other)
      openProject(userDataRoot, other)
    }
    const unopened = join(base, "unopened")
    mkdirSync(unopened)
    using reads = spyOn(fs, "readFileSync")
    using lists = spyOn(fs, "readdirSync")
    for (const cwd of [project, unopened]) {
      const { directories } = await select(["--headless", "--task", "go", "--project-data", join(base, "a")], { base, project: cwd })
      expect(directories.projectRoot).toBe(cwd)
      prepareWorkspaceState(await madeNamedData(directories)).generation.release()
    }
    const asked = [...reads.mock.calls, ...lists.mock.calls].map(([path]) => String(path)).filter((path) => path.startsWith(join(userDataRoot, "projects")))
    expect(asked).toEqual([])
  })

  test("a run makes the folder and nothing among the entries, and the first project of a new account still starts in the Flywheel folder", async () => {
    /** An account that a named run used first, after what `before` did there. */
    async function used(before: (userDataRoot: string) => void) {
      const base = realpathSync(temporaryDirectory("flywheel-named-new-"))
      const project = join(base, "project")
      const userDataRoot = join(base, "home", ".flywheel")
      const dbFile = availabilityAuthorityDbFile(userDataRoot, AVAILABILITY_PROTOCOL_VERSION)
      mkdirSync(project)
      mkdirSync(userDataRoot, { recursive: true })
      before(userDataRoot)
      const { directories } = await select(["--headless", "--task", "go", "--project-data", join(base, "runs", "a")], { base, project })
      expect(await madeNamedData(directories)).toBe(directories)
      await runs(dbFile)
      prepareWorkspaceState(directories).generation.release()
      expect(readdirSync(join(base, "runs"))).toEqual(["a"])
      expect(readdirSync(project)).toEqual([])
      expect(existsSync(join(userDataRoot, "projects"))).toBe(false)
      expect(recordedProjects(userDataRoot)).toEqual([])
      const { id } = openProject(userDataRoot, project)
      return { ...foldersAt(userDataRoot, project), entry: join(userDataRoot, "projects", id), own: join(project, ".flywheel") }
    }
    /** What every run does with the account's quota file. */
    const runs = async (dbFile: string) => { await createAvailabilityAuthority({ dbFile, providerIds: () => [] }).dispose() }

    const fresh = await used(() => {})
    expect<string>(fresh.stateDir).toBe(fresh.entry)
    // An earlier release that ran a project there first leaves the choice to the person.
    const earlier = await used((userDataRoot) => { writeFileSync(availabilityAuthorityDbFile(userDataRoot, 1), "") })
    expect<string>(earlier.stateDir).toBe(earlier.own)
  })

  test("the option takes one value, once", async () => {
    expect(await rootCliAction(["--project-data"])).toEqual({ kind: "error", message: "--project-data requires a value" })
    expect(await rootCliAction(["--project-data", "a", "--project-data=b"])).toEqual({ kind: "error", message: "--project-data may be given once" })
  })
})
