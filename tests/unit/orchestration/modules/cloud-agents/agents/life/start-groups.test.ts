import { describe, expect, test } from "bun:test"
import { createStartGroups } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/start-groups.js"
import type { Capture } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/work-landings.js"

const NONE = { setupScript: "", dependencyFiles: "" }
const IMAGE = { arn: "image", version: "1.0", inputs: { ...NONE, recipe: "1", commit: "image", head: "head" } }

/** Groups over a directory whose readings a test ends by hand. Each pack is too large for the connection, so it is shared. */
function groups() {
  const readings: { readonly agents: readonly string[]; readonly end: (commit: string) => void }[] = []
  const shared = { made: 0, deleted: 0 }
  const clock = { now: 0 }
  const made = createStartGroups({
    gatherMs: 5, now: () => clock.now,
    landings: {
      capture: async (directory, agents) => {
        const { promise, resolve } = Promise.withResolvers<string>()
        readings.push({ agents: [...agents], end: resolve })
        return { directory, commit: await promise, ignoreRules: { excludes: "", pathspecs: [] }, unread: [], withheld: [], submodules: [], setup: NONE, checkout: { format: "sha1", head: "head", shallow: "", lineEndings: {} } } satisfies Capture
      },
      startOf: async () => ({ pack: new Uint8Array(2 * 1024 * 1024), setup: NONE }),
    },
    share: async () => {
      shared.made += 1
      return { address: `address-${shared.made}`, sha256: "0".repeat(64), [Symbol.asyncDispose]: async () => { shared.deleted += 1 } }
    },
  })
  const reading = async (index: number): Promise<(typeof readings)[number]> => {
    for (let turn = 0; turn < 200; turn += 1) {
      const found = readings[index]
      if (found) return found
      await Bun.sleep(2)
    }
    throw new Error(`no reading ${index}`)
  }
  return { groups: made, readings, reading, shared, clock }
}

describe("agents that start in one directory", () => {
  test("share one reading and one pack, which goes when the last of them has its files", async () => {
    const { groups: made, readings, reading, shared } = groups()
    const joining = ["a", "b", "c"].map((agent) => made.join("/tree", agent))
    ;(await reading(0)).end("first")
    const starts = await Promise.all(joining)
    const files = await Promise.all(starts.map(({ start }) => start(IMAGE)))
    expect(readings.map(({ agents }) => agents)).toEqual([["a", "b", "c"]])
    expect(new Set(files.map(({ objects }) => objects.kind === "address" && objects.address))).toEqual(new Set(["address-1"]))
    await starts[0]?.release()
    await starts[0]?.release()
    await starts[1]?.release()
    expect(shared).toEqual({ made: 1, deleted: 0 })
    await starts[2]?.release()
    expect(shared).toEqual({ made: 1, deleted: 1 })
  })

  test("release a pack that waits for AWS at once, and each of them hears of the wait", async () => {
    const heard: string[] = []
    const made = createStartGroups({
      gatherMs: 1,
      landings: {
        capture: async (directory) => ({ directory, commit: "first", ignoreRules: { excludes: "", pathspecs: [] }, unread: [], withheld: [], submodules: [], setup: NONE, checkout: { format: "sha1", head: "head", shallow: "", lineEndings: {} } }),
        startOf: async () => ({ pack: new Uint8Array(2 * 1024 * 1024), setup: NONE }),
      },
      share: async (_image, _file, waiting) => {
        waiting?.onAwsWait?.(true)
        return await new Promise((_resolve, reject) => { waiting?.signal.addEventListener("abort", () => { reject(new Error("released")) }) })
      },
    })
    const [first, second] = await Promise.all([made.join("/tree", "a"), made.join("/tree", "b")])
    const failed = first.start(IMAGE, (waits) => { heard.push(`a ${waits}`) }).catch((error: unknown) => error)
    while (heard.length === 0) await Bun.sleep(1)
    second.start(IMAGE, (waits) => { heard.push(`b ${waits}`) }).catch(() => {})
    expect(heard).toEqual(["a true", "b true"])
    await first.release()
    await second.release()
    expect(await failed).toMatchObject({ message: "released" })
  })

  test("get the next reading when one runs already, which can miss a change from before their launch", async () => {
    const { groups: made, reading, readings } = groups()
    const first = made.join("/tree", "a")
    const running = await reading(0)
    const later = [made.join("/tree", "b"), made.join("/tree", "c")]
    await Bun.sleep(15)
    expect(readings).toHaveLength(1)
    running.end("first")
    ;(await reading(1)).end("second")
    expect((await first).capture.commit).toBe("first")
    expect((await Promise.all(later)).map(({ capture }) => capture.commit)).toEqual(["second", "second"])
    expect(readings[1]?.agents).toEqual(["b", "c"])
  })

  test("do not wait for those of another directory", async () => {
    const { groups: made, reading } = groups()
    void made.join("/tree", "a")
    await reading(0)
    const other = made.join("/other", "b")
    ;(await reading(1)).end("other")
    expect((await other).capture.directory).toBe("/other")
  })

  test("get a new pack when the address of the first one can have ended", async () => {
    const { groups: made, reading, shared, clock } = groups()
    const joining = made.join("/tree", "a")
    ;(await reading(0)).end("first")
    const { start, release } = await joining
    await start(IMAGE)
    clock.now = 11 * 60_000
    const { objects } = await start(IMAGE)
    expect(objects).toMatchObject({ address: "address-2" })
    await release()
    expect(shared).toEqual({ made: 2, deleted: 2 })
  })
})
