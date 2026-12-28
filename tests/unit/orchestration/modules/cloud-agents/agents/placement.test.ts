import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { placeAgent } from "../../../../../../src/orchestration/modules/cloud-agents/agents/placement.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const directory = temporaryDirectories()
const stores: ReturnType<typeof createSqliteEventStore>[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

type Input = Parameters<typeof placeAgent>[0]
const PROJECT: NonNullable<Input["project"]> = { profile: "work", region: "us-west-2", account: "123456789012", agents: "cloud-machines", environment_files: [] }
const PLACED = { account: "123456789012", region: "us-west-2", workTree: "/project" } as const

/** The placements of one project's store. `asked` names what a launch read, in order. */
function launches() {
  const store = createSqliteEventStore(join(directory("cloud-placement-"), "store.sqlite"))
  stores.push(store)
  const reader = asAsyncEventReadSurface(store)
  const asked: string[] = []
  return {
    asked,
    recorded: (): readonly object[] => store.read({ aggregateId: "session:agent" }).map(({ type, payload }) => ({ type, ...payload })),
    place: ({ launch, ...input }: Partial<Omit<Input, "launch">> & { readonly launch?: Partial<Input["launch"]> } = {}) => placeAgent({
      project: PROJECT,
      hasImage: () => { asked.push("image"); return true },
      workTreeOf: async (path) => {
        asked.push("git")
        return path.startsWith("/project") ? { top: "/project", repository: "/project/.git" } : path.startsWith("/linked") ? { top: "/linked", repository: "/project/.git" } : path === "/plain" ? undefined : { top: path, repository: `${path}/.git` }
      },
      reader: { readLatestByAggregateAndTypes: async (...query) => { asked.push("store"); return await reader.readLatestByAggregateAndTypes(...query) } },
      writer: asAsyncEventWriter(store),
      ...input,
      launch: {
        sessionId: "agent", projectRoot: "/project", executionCwd: "/project/src", publishes: false, needsThisComputer: false, headless: false, continued: false,
        repeatsMeasurement: async () => { asked.push("measurement"); return false }, ...launch,
      },
    }),
  }
}

describe("the place of an agent", () => {
  test("is a cloud machine for a project that is set up, also in another work tree of its repository", async () => {
    expect(await launches().place()).toEqual(PLACED)
    expect(await launches().place({ launch: { executionCwd: "/linked/src" } })).toEqual({ ...PLACED, workTree: "/linked" })
  })

  test.each([
    ["the project's setting", { project: { ...PROJECT, agents: "this-computer" } }, "setting"],
    ["a launch that publishes", { launch: { publishes: true } }, "publication"],
    ["a launch that needs this computer", { launch: { needsThisComputer: true } }, "launch"],
    ["a directory of another repository", { launch: { executionCwd: "/other" } }, "directory"],
    ["a directory in no repository", { launch: { executionCwd: "/plain" } }, "directory"],
    ["a repeated measurement", { launch: { repeatsMeasurement: async () => true } }, "measurement"],
  ] satisfies readonly (readonly [string, Parameters<ReturnType<typeof launches>["place"]>[0], string])[])("is the project's computer for %s, and the record says why", async (_name, input, because) => {
    const project = launches()
    expect(await project.place(input)).toBeUndefined()
    expect(project.recorded()).toEqual([{ type: "cloud_machine.placed", place: "this-computer", because }])
  })

  test("costs a new agent nothing without a setup and in a headless run, and records nothing without an image", async () => {
    const project = launches()
    expect(await project.place({ project: undefined })).toBeUndefined()
    expect(await project.place({ launch: { headless: true } })).toBeUndefined()
    expect(project.asked).toEqual([])
    expect(await project.place({ hasImage: () => false })).toBeUndefined()
    expect(project.asked).toEqual(["store"])
    expect(project.recorded()).toEqual([])
  })

  test("stays as it was recorded when the setting, the account, or the image changes, and is recorded once", async () => {
    const project = launches()
    await project.place()
    const later = { launch: { continued: true, publishes: true } }
    expect(await project.place({ ...later, project: { ...PROJECT, agents: "this-computer", account: "999999999999" } })).toEqual(PLACED)
    expect(await project.place({ ...later, project: undefined })).toEqual(PLACED)
    expect(await project.place({ ...later, hasImage: () => false })).toEqual(PLACED)
    expect(project.recorded()).toHaveLength(1)
  })

  test("a new chat lease follows the project setting but recovery keeps the previous lease", async () => {
    const project = launches()
    const chat = { onFailure: () => {} }
    const local = { ...PROJECT, agents: "this-computer" as const }
    expect(await project.place({ launch: { chat } })).toEqual(PLACED)
    expect(await project.place({ project: local, launch: { chat, continued: true } })).toEqual(PLACED)
    expect(await project.place({ project: local, launch: { chat } })).toBeUndefined()
    expect(await project.place({ launch: { chat } })).toEqual(PLACED)
  })

  test("is the project's computer for an agent that ran before the project was set up", async () => {
    const project = launches()
    expect(await project.place({ launch: { continued: true } })).toBeUndefined()
    expect(await project.place({ launch: { continued: true, settles: true } })).toBeUndefined()
    expect(project.recorded()).toEqual([])
  })

  test("is not decided when the record cannot be written, so the launch fails and nothing moves the agent", async () => {
    const refused = launches().place({ writer: { append: async () => { throw new Error("the store is full") } } })
    await expect(refused).rejects.toThrow("the store is full")
  })
})
