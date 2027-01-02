import { describe, expect, mock, test } from "bun:test"
import { join } from "node:path"
import type { ClientPlaces } from "../../../../../src/orchestration/app-service/projections/client-places.js"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import type { BranchAnswer } from "../../../../../src/orchestration/modules/github-status/branch-reading.js"
import { createGithubStatusService, type GithubStatusServiceOptions } from "../../../../../src/orchestration/modules/github-status/service.js"
import type { GithubReading } from "../../../../../src/protocol/modules/github-status.js"
import type { FrontendEvent } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { budgetCursor } from "../../../../../src/protocol/session/budget-protocol-types.js"
import { statusCursor, type StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"

const temporaryDirectory = temporaryDirectories()
const PROJECT = "/work/app"
const headerOf = (projectRoot: string, header: readonly string[]) => `[projects.${JSON.stringify(projectRoot)}]\nheader = ${JSON.stringify(header)}\n`
const settled = () => new Promise<void>((resolve) => setImmediate(resolve))

const passed: GithubReading = { kind: "commit", pullRequest: null, checks: { state: "passed", count: 1, total: 1 } }
const failed: GithubReading = { kind: "commit", pullRequest: null, checks: { state: "failed", count: 1, total: 1 } }
const empty = (reason: Extract<GithubReading, { kind: "empty" }>["reason"]): GithubReading => ({ kind: "empty", reason })

const status = (activity: StatusView["activity"]): StatusView => ({
  activity, activityStartedAt: null, settledOutputPosition: null, connectionState: "connected", workingChildCount: 0, activeBackgroundCommands: [],
  activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false, startedAt: 0, streamingStartedAt: null,
  accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
})

/** The service over a real configuration owner, with one attached client that
 *  shows chat `one` in /repo on branch feature. */
async function harness(options: { readonly header?: readonly string[]; readonly refreshMs?: number; readonly attached?: boolean; readonly clearTimer?: GithubStatusServiceOptions["clearTimer"] } = {}) {
  const configPath = join(temporaryDirectory("github-status-"), "flywheel.toml")
  await Bun.write(configPath, headerOf(PROJECT, options.header ?? ["ci"]))
  const config = await createRuntimeConfigOwner({ configPath, watch: false })
  const placeListeners = new Set<() => void>()
  const frontendListeners = new Set<(event: FrontendEvent) => void>()
  const pathListeners = new Set<(path: string) => void>()
  const directories: ReturnType<ClientPlaces["directories"]> = { "/repo": { branch: "feature" } }
  const live = {
    attached: options.attached ?? true, enabled: true, now: 1_000_000, directories,
    sessions: new Map([["one", "/repo"]]),
    present: new Set<string>(),
  }
  const places: ClientPlaces = {
    attached: () => live.attached, directories: () => live.directories, directoryOf: (sessionId) => live.sessions.get(sessionId), present: () => live.present,
    subscribe: (listener) => { placeListeners.add(listener); return () => { placeListeners.delete(listener) } },
  }
  const asked: string[] = []
  const signals: AbortSignal[] = []
  const answers: ((answer: BranchAnswer) => void)[] = []
  const published: RuntimeUiPatchInput[] = []
  const service = createGithubStatusService({
    config, directories: { ...projectFolders(PROJECT), userDataRoot: "/scratch/data", accountHome: "/scratch/home", executionCwd: PROJECT }, clientPlaces: () => places, enabled: () => live.enabled, onSelectionChanged: () => () => {},
    launcher: refusingLauncher,
    onFrontendEvent: (listener) => { frontendListeners.add(listener); return () => { frontendListeners.delete(listener) } },
    publish: (input) => { published.push(input); return undefined },
  }, {
    read: (directory, branch, signal) => {
      asked.push(`${directory} ${branch}`)
      signals.push(signal)
      return new Promise((resolve) => { answers.push(resolve) })
    },
    loginShellPath: { current: () => undefined, watch: (listener) => { pathListeners.add(listener); return () => { pathListeners.delete(listener) } } },
    ...(options.clearTimer === undefined ? {} : { clearTimer: options.clearTimer }),
    ...(options.refreshMs === undefined ? { now: () => live.now } : { refreshMs: options.refreshMs }),
  })
  service.start?.()
  const patch = (event: RuntimeUiPatchInput) => { for (const listener of frontendListeners) listener({ type: "patch", patch: { ...event, position: 1, prevPosition: 0 } }) }
  return {
    service, live, asked, signals, published, config, patch,
    async change(edit: () => void) { edit(); for (const listener of placeListeners) listener(); await settled() },
    /** Saves the header of a project, this service's own by default, in place of what the file held. */
    async choose(header: readonly string[], projectRoot = PROJECT) { await Bun.write(configPath, headerOf(projectRoot, header)); await config.refresh(); await settled() },
    /** Answers the oldest request that still waits. */
    async answer(reading: GithubReading) { answers.shift()?.({ reading }); await settled() },
    async endTurn(sessionId: string) {
      for (const activity of ["thinking", "idle"] as const) patch({ cursor: statusCursor(sessionId), payload: { kind: "status.updated", status: status(activity) } })
      await settled()
    },
    async pathFound() { for (const listener of pathListeners) listener("/login/path"); await settled() },
    async [Symbol.asyncDispose]() {
      const disposed = service.dispose()
      for (const answer of answers) answer({ reading: empty("failed") })
      await disposed
      await config.dispose()
    },
  }
}

const shown = (reading: GithubReading, branch = "feature") => ({ directories: { "/repo": { branch, reading } } })

describe("the GitHub status service", () => {
  test("asks nothing until a reading that needs GitHub is chosen in its own project, and stops when none is", async () => {
    await using h = await harness({ header: ["context", "time"] })
    await h.endTurn("one")
    await h.change(() => { h.live.present.add("one") })
    expect(h.asked).toEqual([])
    expect(h.service.view()).toBeNull()
    expect(h.published).toEqual([])

    await h.choose(["ci", "pull-request"], "/work/other")
    await h.endTurn("one")
    expect(h.asked, "a choice in another project").toEqual([])
    expect(h.service.view()).toBeNull()

    await h.choose(["time", "pull-request"])
    expect(h.asked).toEqual(["/repo feature"])
    await h.choose(["time"])
    expect(h.signals[0]?.aborted).toBe(true)
    expect(h.service.view()).toBeNull()
    await h.endTurn("one")
    expect(h.asked).toHaveLength(1)
  })

  test("asks nothing while no client is attached or the module is off", async () => {
    await using h = await harness({ attached: false })
    await h.endTurn("one")
    expect(h.asked).toEqual([])
    await h.change(() => { h.live.attached = true })
    expect(h.asked).toHaveLength(1)
    await h.answer(passed)
    await h.change(() => { h.live.enabled = false })
    await h.endTurn("one")
    expect(h.asked).toHaveLength(1)
    expect(h.service.view()).toBeNull()
  })

  test("many chats, clients, draws, and ticks on one branch share one request", async () => {
    await using h = await harness()
    await h.answer(passed)
    await h.change(() => { for (let chat = 0; chat < 50; chat++) h.live.sessions.set(`chat-${chat}`, "/repo") })
    const { length } = h.published
    for (let draw = 0; draw < 50; draw++) {
      expect(h.service.view()).toEqual(shown(passed))
      h.patch({ cursor: statusCursor("one"), payload: { kind: "status.updated", status: status("thinking") } })
      h.patch({ cursor: budgetCursor("one"), payload: { kind: "budget.updated", budget: { totalsLoading: true } } })
      await h.change(() => { h.live.present = new Set([`chat-${draw}`]) })
    }
    expect(h.asked).toEqual(["/repo feature"])
    expect(h.published).toHaveLength(length)
  })

  test("asks at the end of a turn, and once more when turns end while a request runs", async () => {
    await using h = await harness()
    h.live.sessions.set("two", "/repo")
    await h.answer(passed)
    await h.endTurn("one")
    expect(h.asked).toHaveLength(2)
    await h.endTurn("two")
    await h.endTurn("one")
    expect(h.asked).toHaveLength(2)
    await h.answer(passed)
    expect(h.asked).toHaveLength(3)
    await h.answer(failed)
    expect(h.asked).toHaveLength(3)
    expect(h.service.view()).toEqual(shown(failed))
  })

  test("a branch change clears the reading at once, and the answer about the earlier branch is dropped", async () => {
    await using h = await harness()
    await h.answer(passed)
    await h.endTurn("one")
    await h.change(() => { h.live.directories = { "/repo": { branch: "next" } } })
    expect(h.service.view()).toEqual({ directories: {} })
    expect(h.published.at(-1)?.payload).toEqual({ kind: "github_status.changed", status: { directories: {} } })
    expect(h.asked).toEqual(["/repo feature", "/repo feature", "/repo next"])
    await h.answer(passed)
    expect(h.service.view()).toEqual({ directories: {} })
    await h.answer(failed)
    expect(h.service.view()).toEqual(shown(failed, "next"))
    await h.change(() => { h.live.directories = { "/repo": {} } })
    expect(h.service.view()).toEqual({ directories: {} })
    expect(h.asked).toHaveLength(3)
  })

  test("a failed refresh keeps what GitHub answered, and a commit that is no longer pushed does not", async () => {
    await using h = await harness()
    await h.answer(empty("gh-missing"))
    expect(h.service.view()).toEqual(shown(empty("gh-missing")))
    await h.pathFound()
    await h.answer(passed)
    for (const reason of ["failed", "signed-out", "gh-missing"] as const) {
      await h.endTurn("one")
      await h.answer(empty(reason))
      expect(h.service.view()).toEqual(shown(passed))
    }
    await h.endTurn("one")
    await h.answer(empty("not-pushed"))
    expect(h.service.view()).toEqual(shown(empty("not-pushed")))
  })

  test("asks again on a timer while a person is present, and not while nobody is", async () => {
    await using h = await harness({ refreshMs: 5 })
    await h.answer(passed)
    await Bun.sleep(15)
    expect(h.asked).toHaveLength(1)
    await h.change(() => { h.live.present.add("one") })
    for (let round = 2; round <= 4; round++) {
      for (let wait = 0; wait < 100 && h.asked.length < round; wait++) await Bun.sleep(2)
      expect(h.asked).toHaveLength(round)
      await h.answer(passed)
    }
    await h.change(() => { h.live.present.clear() })
    const count = h.asked.length
    await Bun.sleep(15)
    expect(h.asked).toHaveLength(count)
  })

  test("asks about a few directories at once, where a person is first, and not about one that was let go while it waited", async () => {
    await using h = await harness({ header: ["time"] })
    const directory = (index: number, branch = "feature") => [`/tree-${index}`, { branch }] as const
    const trees = Array.from({ length: 9 }, (_, index) => directory(index))
    await h.change(() => {
      h.live.directories = Object.fromEntries(trees)
      h.live.sessions.set("front", "/tree-8")
      h.live.present.add("front")
    })
    await h.choose(["ci"])
    expect(h.asked).toEqual(["/tree-8 feature", "/tree-0 feature", "/tree-1 feature", "/tree-2 feature"])
    await h.change(() => { h.live.directories = Object.fromEntries([...trees.slice(0, 3), directory(4, "next"), ...trees.slice(5)]) })
    h.live.sessions.set("front", "/tree-7")
    expect(h.asked).toHaveLength(4)
    for (const next of ["/tree-7 feature", "/tree-5 feature", "/tree-6 feature", "/tree-4 next"]) {
      await h.answer(passed)
      expect(h.asked.at(-1)).toBe(next)
    }
    for (let left = 0; left < 4; left++) await h.answer(passed)
    expect(h.asked).toHaveLength(8)
    expect(Object.keys(h.service.view()?.directories ?? {})).toHaveLength(8)
  })

  test("an answer and a person's move touch no directory that was let go, and an answer touches only its own", async () => {
    const cleared = mock((timer: Parameters<typeof clearTimeout>[0]) => { clearTimeout(timer) })
    const work = async (letGo: number, held: number) => {
      await using h = await harness({ clearTimer: cleared })
      await h.answer(passed)
      for (let index = 0; index < letGo; index++) {
        await h.change(() => { h.live.directories = { [`/old-${index}`]: { branch: "feature" } } })
        await h.answer(passed)
      }
      await h.change(() => { h.live.directories = Object.fromEntries(["/repo", ...Array.from({ length: held }, (_, index) => `/held-${index}`)].map((name) => [name, { branch: "feature" }])) })
      for (let index = 0; index < held; index++) await h.answer(passed)
      await h.endTurn("one")
      cleared.mockClear()
      await h.answer(failed)
      const answer = cleared.mock.calls.length
      cleared.mockClear()
      await h.change(() => { h.live.present.add("one") })
      return { answer, move: cleared.mock.calls.length }
    }
    const least = await work(0, 1)
    expect(await work(20, 1)).toEqual(least)
    expect((await work(0, 20)).answer).toBe(least.answer)
  })

  test("a client that comes back sees the last reading at once, and it is read again only when it is old", async () => {
    await using h = await harness()
    await h.answer(passed)
    const { directories } = h.live
    const leave = () => h.change(() => { h.live.attached = false; h.live.directories = {} })
    const comeBack = () => h.change(() => { h.live.attached = true; h.live.directories = directories })
    await leave()
    await comeBack()
    expect(h.service.view()).toEqual(shown(passed))
    expect(h.asked).toHaveLength(1)
    await leave()
    h.live.now += 60_000
    await comeBack()
    expect(h.service.view()).toEqual(shown(passed))
    expect(h.asked).toHaveLength(2)
  })
})
