import { describe, expect, test } from "bun:test"

import type { ProjectId } from "../../../../src/infra/projects/project-records.js"
import type { AccountService, ProjectSlot } from "../../../../src/orchestration/app-service/account/account-service.js"
import { startAccountWebAddresses, type ProjectBrowserState } from "../../../../src/orchestration/app-service/account/web-serving/account-web-addresses.js"
import { createProjectStates } from "../../../../src/orchestration/app-service/account/known/project-states.js"
import type { ControlUiAssetState } from "../../../../src/orchestration/app-service/account/web-serving/control-ui-assets.js"
import { createAccountHubHandler, type AccountHubOptions, type AccountHubProject } from "../../../../src/orchestration/app-service/account/web-serving/hub.js"
import type { ProjectHolder } from "../../../../src/protocol/runtime/project-holder.js"
import { ServeStartupFailure } from "../../../../src/protocol/runtime/serve-handshake.js"
import { projectAt, projectFolders, temporaryDirectories } from "../../../helpers/directories.js"

const temporary = temporaryDirectories()
const record = { id: projectAt("alpha-1"), projectRoot: "/work/alpha", label: "alpha", lastAttachedAt: 1, address: { name: "/work/alpha", port: 0 } }
const resolved = { kind: "resolved" as const, root: "/build/webview", identity: "a".repeat(64) }

interface Runtime {
  readonly browserState: ProjectBrowserState | undefined
  readonly openBrowser: () => Promise<string>
  readonly holdClient: () => () => void
  readonly dispose: () => Promise<void>
}

function browserProject(browserState: ProjectBrowserState | undefined): Runtime {
  return { browserState, openBrowser: async () => "", holdClient: () => () => {}, dispose: async () => {} }
}

const runtime = browserProject({ kind: "ready", link: "http://127.0.0.1:43110/#token=a" })

/** An account service whose one project is in `slot`, and which opens nothing. */
function serviceHolding(slot: ProjectSlot<Runtime> | undefined): AccountService<Runtime> {
  return {
    open: async () => { throw new Error("this test opens no project") },
    close: async () => {},
    closeFor: async () => { throw new Error("this test closes no project") },
    release: async () => "closed",
    removalPending: () => false,
    released: () => false,
    state: () => undefined,
    project: () => slot,
    slots: () => new Map(),
    watch: () => () => {},
    openAdmission: () => false,
    closeAdmission: () => {},
    dispose: async () => {},
  }
}

/** The hub's listing of the one registered project while the service holds
 *  `slot` for it and the web client's files are in `assets`. The addresses
 *  stop before they read the registry, so no project address binds. */
async function hubReading(slot: ProjectSlot<Runtime> | undefined, assets: ControlUiAssetState, released = false): Promise<AccountHubProject | undefined> {
  let hub: AccountHubOptions | undefined
  const service = { ...serviceHolding(slot), released: () => released }
  const registry = { list: () => [record], read: () => record, folders: () => projectFolders(record.projectRoot), forget: () => {}, setProjectColor: () => {}, watch: () => () => {} }
  startAccountWebAddresses({
    lane: "installed",
    hubKeyPath: "/scratch/hub.web-token",
    service,
    registry,
    known: createProjectStates({ service: () => service, registry, forgotten: () => {} }),
    assets: { prepare: () => assets, openable: async () => {} },
    startHub: (options) => {
      hub = options
      return { origin: "http://127.0.0.1:43100", held: () => true, stop: () => {} }
    },
  }).stop()
  if (hub === undefined) throw new Error("the addresses started no hub")
  return (await hub.listProjects())[0]
}

describe("the hub's view of a project", () => {
  test("stays starting until the web client can be served, then opens with its link", async () => {
    expect(await hubReading(undefined, resolved, true)).toMatchObject({ state: "asleep", released: true })
    expect(await hubReading(undefined, resolved)).toMatchObject({ state: "asleep" })
    expect(await hubReading({ state: "opening", opening: Promise.resolve(runtime) }, resolved)).toMatchObject({ state: "starting" })
    // The composition is open but the client's files are still being located
    // or built: a redirect now would land on the placeholder page.
    expect(await hubReading({ state: "open", runtime }, { kind: "preparing" })).toMatchObject({ state: "starting" })
    expect(await hubReading({ state: "open", runtime }, resolved)).toMatchObject({ state: "open", link: "http://127.0.0.1:43110/#token=a" })
    expect(await hubReading({ state: "open", runtime }, { kind: "failed", error: "the web client is not at /build/webview" })).toMatchObject({ state: "unavailable", error: "the web client is not at /build/webview" })
    expect(await hubReading({ state: "failed", error: new Error("could not start") }, resolved)).toMatchObject({ state: "failed", error: "could not start" })
  })

  test("shows the owned browser start as pending or unavailable without marking the project itself failed", async () => {
    expect(await hubReading({ state: "open", runtime: browserProject(undefined) }, resolved)).toMatchObject({ state: "starting" })
    expect(await hubReading({ state: "open", runtime: browserProject({ kind: "failed", error: "listener failed" }) }, resolved)).toMatchObject({ state: "unavailable", error: "listener failed" })
  })

  test("a project a newer release saved reads as the same refusal and update every client shows", async () => {
    const refused = new Error("project state is unavailable", { cause: new ServeStartupFailure("newer state", { kind: "state-from-newer-release", stateEpoch: 99, readableEpoch: 2 }) })
    expect(await hubReading({ state: "failed", error: refused }, resolved)).toMatchObject({
      state: "failed",
      error: "Flywheel cannot open this project: a newer Flywheel release saved its state (state version 99; this release reads version 2). Update Flywheel with `flywheel update`, then open the project again.",
    })
  })

  test("the hub shows the state version and the folder to move for an older project", async () => {
    const refused = new ServeStartupFailure("older state", { kind: "state-from-older-release", stateEpoch: 1 })
    const project = await hubReading({ state: "failed", error: refused }, resolved)
    expect(project).toMatchObject({ state: "failed", error: expect.stringMatching(/state version 1.*Move the `.flywheel` folder.*open the project again/) })
  })

  test("reports closing separately from opening", async () => {
    expect(await hubReading({ state: "closing", closing: Promise.resolve() }, resolved)).toMatchObject({ state: "closing" })
  })
})

test("hub admission gives one project a durable grant and carries each switch target once", async () => {
  const origin = "http://127.0.0.1:43110"
  const second = { ...record, id: projectAt("beta-2") }
  const opened: string[] = []
  const service = {
    ...serviceHolding({ state: "open", runtime }),
    open: async (id: ProjectId, reason?: string) => {
      opened.push(`${reason}:${id}`)
      return { ...runtime, openBrowser: async () => "http://127.0.0.1:43200/#token=b" }
    },
  }
  const colors: [ProjectId, number][] = []
  const registry = {
    list: () => [record, second],
    read: (id: ProjectId) => [record, second].find(project => project.id === id),
    folders: () => projectFolders(record.projectRoot), forget: () => {}, watch: () => () => {},
    setProjectColor: (id: ProjectId, slot: number) => { colors.push([id, slot]) },
  }
  const callers: string[] = []
  const choices: unknown[] = []
  let hub!: ReturnType<typeof createAccountHubHandler>
  const hubOrigin = "http://127.0.0.1:41000"
  const options = {
    lane: "installed" as const, hubKeyPath: temporary("hub-") + "/key", service, registry,
    known: createProjectStates({ service: () => service, registry, forgotten: () => {} }),
    assets: { prepare: () => resolved, openable: async () => {} },
    startHub: (config: AccountHubOptions) => {
      hub = createAccountHubHandler(config, hubOrigin)
      return { origin: hubOrigin, held: () => true, stop: () => {} }
    },
    projectOffers: (caller: string) => ({
      read: async () => {
        callers.push(caller)
        return [{ id: "opaque", name: "beta", kind: "new" as const, folder: "/private/beta", means: "inside /private" }]
      },
      add: async (choice: { readonly kind: "offer"; readonly id: string }) => {
        callers.push(caller)
        choices.push(choice)
        return { kind: "added" as const, project: second.id }
      },
    }),
    serveWeb: async (write: (lines: Uint8Array) => Promise<void>) => write(new TextEncoder().encode("catalog\n")),
  }
  let addresses = startAccountWebAddresses(options)
  try {
    const post = (path: string, credential: string) => hub(new Request(hubOrigin + path, { method: "POST", headers: { Host: new URL(hubOrigin).host, Origin: hubOrigin, Authorization: `Bearer ${credential}` } }))
    const code = new URLSearchParams(new URL(await addresses.hubLink()).hash.slice(1)).get("code")
    const key = await (await post("/key", String(code))).text()
    const { link } = await (await post("/projects/" + record.id, key)).json()
    const ticket = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get("account")
    expect(ticket(link)).toBeTruthy()
    expect(link).not.toContain(key)
    const tab = crypto.randomUUID()
    const ask = (operation: string, credential: string | null, body?: unknown, id = record.id, served = origin, client: string = tab) =>
      addresses.accountResponse(id, new Request(served + "/account/installed/" + operation, {
        method: "POST", headers: { "X-Flywheel-Account": credential ?? "", "X-Flywheel-Client": client }, body: JSON.stringify(body),
      }), served)
    for (const denied of [null, "a", key]) {
      expect((await ask("feed", denied)).status).toBe(403)
      expect((await ask("offers", denied, { kind: "read" })).status).toBe(403)
      expect((await ask("forget", denied, { projectId: second.id })).status).toBe(403)
      expect((await ask("color", denied, { projectId: second.id, slot: 3 })).status).toBe(403)
      expect((await ask("open", denied, { projectId: second.id, target: { kind: "new" } })).status).toBe(403)
    }
    const { grant, projectId } = await (await ask("enter", ticket(link))).json()
    expect(projectId).toBe(record.id)
    expect(grant).not.toBe(key)
    expect((await ask("enter", ticket(link))).status).toBe(403)
    expect((await ask("feed", grant, undefined, second.id)).status).toBe(403)
    expect((await ask("feed", grant, undefined, record.id, "http://127.0.0.1:43200")).status).toBe(403)
    expect(await (await ask("feed", grant)).text()).toBe("catalog\n")
    expect((await ask("offers", grant, { kind: "folders", path: "/private" })).status).toBe(400)
    expect((await ask("offers", grant, { kind: "offer", id: "opaque", path: "/private" })).status).toBe(400)
    expect(await (await ask("offers", grant, { kind: "read" })).json()).toEqual([{ id: "opaque", name: "beta", kind: "new" }])
    const choice = { kind: "offer", id: "opaque" }
    expect(await (await ask("offers", grant, choice)).json()).toEqual({ kind: "added", project: second.id })
    await ask("offers", grant, { kind: "read" }, record.id, origin, crypto.randomUUID())
    expect(callers).toHaveLength(3)
    expect(callers[1]).toBe(callers[0])
    expect(callers[2]).not.toBe(callers[0])
    expect(choices).toEqual([choice])
    expect((await ask("color", grant, { projectId: second.id, slot: 12 })).status).toBe(400)
    expect((await ask("color", grant, { projectId: second.id, slot: 3 })).status).toBe(204)
    expect(colors).toEqual([[second.id, 3]])
    expect(opened).toEqual([])
    const target = { kind: "session", sessionId: "duplicate", action: "markUnread" }
    expect((await ask("open", grant, { projectId: second.id, target: { ...target, action: "send" } })).status).toBe(400)
    const answer = await (await ask("open", grant, { projectId: second.id, target })).json()
    expect(opened).toEqual(["explicit open:" + second.id])
    expect(answer.link).not.toContain("duplicate")
    const enterDestination = () => ask("enter", ticket(answer.link), undefined, second.id, new URL(answer.link).origin)
    expect(await (await enterDestination()).json()).toMatchObject({ projectId: second.id, target })
    expect((await enterDestination()).status).toBe(403)
    expect(await (await ask("forget", grant, { projectId: second.id })).json()).toBe("in-use")
    const added = await (await post("/projects/" + second.id + "/new", key)).json()
    const arrive = await ask("enter", ticket(added.link), undefined, second.id, new URL(added.link).origin)
    expect(await arrive.json()).toMatchObject({ projectId: second.id, target: { kind: "new" } })
    addresses.stop()
    addresses = startAccountWebAddresses(options)
    expect(await (await ask("enter", grant)).json()).toMatchObject({ projectId: record.id, grant })
  } finally { addresses.stop() }
})

describe("a project's own address follows its record", () => {
  test("it answers once another process lists the project and stops once one removes it, and is left to a process that has the project open", async () => {
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
    const origin = `http://127.0.0.1:${free.port}`
    const project = { ...record, address: { name: record.address.name, port: Number(free.port) } }
    await free.stop(true)
    const answers = (): Promise<number | "refused"> => fetch(origin).then(({ status }) => status, () => "refused" as const)

    let listed = false
    let holder: ProjectHolder | undefined
    const watchers = new Set<(id: ProjectId) => void>()
    const registry = {
      list: () => listed ? [project] : [],
      projectReleases: (lane: string) => ({
        read: (id: ProjectId, refresh?: boolean) => refresh && id === project.id && lane === "dev" && releasedElsewhere ? "released" as const : undefined,
        write: async () => { throw new Error("unexpected write") },
      }),
      read: () => listed ? project : undefined,
      folders: () => projectFolders(project.projectRoot),
      forget: () => {},
      setProjectColor: () => {},
      watch: (watcher: (id: ProjectId) => void) => {
        watchers.add(watcher)
        return () => { watchers.delete(watcher) }
      },
    }
    const recorded = (shown: boolean): void => {
      listed = shown
      for (const watcher of watchers) watcher(project.id)
    }
    let releasedElsewhere = false
    const requests: ProjectId[] = []
    const service = { ...serviceHolding(undefined), open: async (id: ProjectId) => { requests.push(id); return runtime } }
    const addresses = startAccountWebAddresses({
      lane: "installed",
      hubKeyPath: "/scratch/hub.web-token",
      service,
      registry,
      known: createProjectStates({ service: () => service, registry, forgotten: () => {}, holderOf: () => holder }),
      assets: { prepare: () => resolved, openable: async () => {} },
      startHub: () => ({ origin: "http://127.0.0.1:43100", held: () => true, stop: () => {} }),
    })
    try {
      await Promise.resolve()
      expect(await answers()).toBe("refused")
      recorded(true)
      expect(await answers()).toBe(503)
      const redial = (search: string) => fetch(`${origin}/socket${search}`, { method: "POST", headers: { Origin: origin } })
      await redial("")
      releasedElsewhere = true
      expect((await redial("")).status).toBe(409)
      expect((await redial("?lane=dev")).status).toBe(409)
      await redial("?lane=installed")
      expect(requests).toEqual([project.id, project.id])
      recorded(false)
      expect(await answers()).toBe("refused")
      holder = "dev"
      recorded(true)
      expect(await answers()).toBe("refused")
    } finally {
      addresses.stop()
    }
    expect(watchers.size).toBe(0)
  })
})
