import { afterEach, describe, expect, test } from "bun:test"
import { createAccountFileHints } from "../../../../../../../src/orchestration/app-service/account/projects/account-module-services.js"
import { createRuntimeConfigOwner } from "../../../../../../../src/orchestration/config/runtime-config-owner.js"
import { createCloudMachinesAccountService } from "../../../../../../../src/orchestration/modules/cloud-agents/control/account-service.js"
import { createLiveAccount } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/live/live-account.js"
import { createLiveRecorder } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/live/live-recorder.js"
import { createLiveStore, liveFile } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/live/live-store.js"
import { createLiveView } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/live/live-view.js"
import { changeCloudAgentsProject } from "../../../../../../../src/orchestration/modules/cloud-agents/config.js"
import { temporaryDirectories } from "../../../../../../helpers/directories.js"
import { eventually } from "../../_in-memory-machine.js"

/** What a runtime of a project records, as the account service of another process reads it from the one file. */

const directory = temporaryDirectories()
const closers: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of closers.splice(0).toReversed()) await close() })

const MINUTE = 60_000
const NOON = new Date(2026, 0, 5, 12).getTime()
const PLACE = { account: "123456789012", region: "us-west-2" }

function computer() {
  const userDataRoot = directory("cloud-live-")
  const clock = { now: NOON }
  const now = (): number => clock.now
  const { read, write } = createLiveStore(userDataRoot, "installed")
  /** The account's watch of its data root, which hears of each write at once here. */
  const { onAccountFile, heard } = createAccountFileHints()
  return {
    clock, write,
    runtime: (projectRoot = "/project") => createLiveRecorder({ store: { read, async write(...entry) {
      await write(...entry)
      heard(liveFile("installed"))
    } }, projectRoot, now }),
    view() {
      const view = createLiveView({ userDataRoot, lane: "installed", onAccountFile, now })
      closers.push(() => { view[Symbol.dispose]() })
      return view
    },
  }
}
const machine = { agent: "Builder", region: "us-west-2", startedAt: NOON }

describe("the machines that the clients see", () => {
  test("have their agent, state, wait, and running time, which stops when AWS suspends a machine that rests", async () => {
    const { runtime, view, clock } = computer()
    const recorder = runtime()
    recorder.add("one", machine, "starting")
    recorder.change("one", { id: "microvm-1", detail: "Waiting for AWS" })
    const memory = { peakBytes: 7 * 2 ** 30, totalBytes: 8 * 2 ** 30, kills: 2 }
    recorder.change("one", { memory })
    await recorder.leave()
    const seen = view()
    // Nothing reaches the machine since noon, so AWS suspends it five minutes later and ends it after an hour more.
    expect(seen.of("/project")).toEqual([{ id: "microvm-1", agent: "Builder", state: "running", detail: "Waiting for AWS", memory, ranMs: 0, runsSince: NOON }])
    clock.now = NOON + 6 * MINUTE
    expect(seen.of("/project")).toMatchObject([{ state: "suspended", ranMs: 5 * MINUTE }])
    expect(seen.today()).toEqual([{ region: "us-west-2", ranMs: 5 * MINUTE, running: 0 }])
    clock.now = NOON + 66 * MINUTE
    expect(seen.of("/project")).toEqual([])
    expect(seen.of("/another")).toEqual([])
  })

  test("count today after AWS ended them while nobody reached them, and not on the next day", async () => {
    const { runtime, view, clock } = computer()
    const recorder = runtime()
    recorder.add("rested", machine, "working")
    // AWS ends this one two minutes after noon by its age, before its rest would suspend it.
    recorder.add("old", { ...machine, region: "eu-west-1", startedAt: NOON - (8 * 60 - 2) * MINUTE }, "working")
    await recorder.leave()
    const seen = view()
    clock.now = NOON + 66 * MINUTE
    expect(seen.of("/project")).toEqual([])
    expect(seen.today()).toEqual([{ region: "us-west-2", ranMs: 5 * MINUTE, running: 0 }, { region: "eu-west-1", ranMs: 8 * 60 * MINUTE, running: 0 }])
    clock.now = NOON + 24 * 60 * MINUTE
    expect(seen.today()).toEqual([])
  })

  test("count a suspended machine that goes on again without the time of its rest", async () => {
    const { runtime, view, clock } = computer()
    const recorder = runtime()
    recorder.add("one", machine, "working")
    recorder.change("one", { activity: "resting" })
    clock.now = NOON + 30 * MINUTE
    recorder.change("one", { activity: "working" })
    clock.now = NOON + 40 * MINUTE
    recorder.ended("one")
    await recorder.leave()
    expect(view().today()).toEqual([{ region: "us-west-2", ranMs: 15 * MINUTE, running: 0 }])
  })

  test("sum today over all projects, and forget the ones of the day before", async () => {
    const { runtime, view, clock } = computer()
    for (const project of ["/one", "/two"]) {
      const recorder = runtime(project)
      recorder.add("machine", { ...machine, startedAt: NOON - 10 * MINUTE }, "working")
      recorder.ended("machine")
      await recorder.leave()
    }
    const seen = view()
    expect(seen.today()).toEqual([{ region: "us-west-2", ranMs: 20 * MINUTE, running: 0 }])
    clock.now = NOON + 24 * 60 * MINUTE
    expect(seen.today()).toEqual([])
  })

  test("keep the running time of a machine that the next runtime finds again", async () => {
    const { runtime, view, clock } = computer()
    const first = runtime()
    first.add("one", machine, "working")
    clock.now = NOON + 10 * MINUTE
    await first.leave()
    clock.now = NOON + 45 * MINUTE
    const next = runtime()
    next.add("one", machine, "working")
    clock.now = NOON + 50 * MINUTE
    next.ended("one")
    await next.leave()
    expect(view().today()).toEqual([{ region: "us-west-2", ranMs: 20 * MINUTE, running: 0 }])
  })

  test("reach an account service that already runs", async () => {
    const { runtime, view } = computer()
    const seen = view()
    let heard = 0
    seen.subscribe(() => { heard += 1 })
    const recorder = runtime()
    recorder.add("one", machine, "working")
    await eventually("the change", () => heard > 0)
    expect(seen.of("/project")).toEqual([{ id: "one", agent: "Builder", state: "running", ranMs: 0, runsSince: NOON }])
    await recorder.leave()
  })
})

describe("what a runtime found", () => {
  /** The account side of two set-up projects in one place, whose images were built at `builtAt`. */
  async function account(view: ReturnType<ReturnType<typeof computer>["view"]>, builtAt = 0) {
    const userDataRoot = directory("cloud-live-account-")
    const config = await createRuntimeConfigOwner({ userDataRoot, watch: false })
    for (const root of ["/project", "/sibling"]) await changeCloudAgentsProject(config, root, () => ({ profile: "work", ...PLACE, agents: "cloud-machines", environment_files: [] }))
    const service = createCloudMachinesAccountService({ userDataRoot, lane: "installed", config, launcher: { spawnOwned: () => { throw new Error("no program starts") } } })
    closers.push(async () => {
      await service.dispose()
      await config.dispose()
    })
    return createLiveAccount({ ...service, image: () => ({ arn: "image", state: "ready", active: { version: "1.0", builtAt, inputs: { setupScript: "", dependencyFiles: "", recipe: "1", commit: "c", head: "h" } } }) }, view)
  }

  test("a refused identity is stated for every project of its place, told once, and ends when AWS accepts it again", async () => {
    const { runtime, view } = computer()
    const { account: made } = await account(view())
    let heard = 0
    closers.push(made.subscribe(() => { heard += 1 }))
    const recorder = runtime()
    recorder.refused(PLACE, "AWS refuses the identity.")
    recorder.add("one", machine, "working")
    await eventually("the refusal", () => made.identityRefusal("/project") !== undefined)
    recorder.change("one", { detail: "Waiting" })
    await Bun.sleep(80)
    expect([made.identityRefusal("/project"), made.identityRefusal("/sibling"), heard]).toEqual(["AWS refuses the identity.", "AWS refuses the identity.", 1])
    recorder.accepted(PLACE)
    await eventually("the end", () => made.identityRefusal("/project") === undefined)
    expect(heard).toBe(2)
    await recorder.leave()
  })

  test("an outdated image is asked for once, and not again after a newer build", async () => {
    const { write, view } = computer()
    const before = { machines: {}, ended: { day: NOON, ranMs: {} } }
    await write("/source", { ...before, outdated: { reasons: ["bytes", "age", "commits"], at: NOON } })
    await write("/project", { ...before, outdated: { reasons: ["bytes", "recipe"], at: NOON } })
    const asked: string[] = []
    const ask = (projectRoot: string, reasons: readonly string[]): void => { asked.push(`${projectRoot} ${reasons.join(", ")}`) }
    ;(await account(view())).followOutdated(ask)
    expect(asked).toEqual(["/project recipe"])
    ;(await account(view(), NOON + 1)).followOutdated(ask)
    expect(asked).toHaveLength(1)
  })
})
