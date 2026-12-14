import { expect, jest, test } from "bun:test"
import type { TranscriptFindRequest } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { mountToolGroup } from "../render-ownership-loader-fixture.js"

async function settle() {
  jest.advanceTimersByTime(600)
  for (let turn = 0; turn < 8; turn++) await Promise.resolve()
}

test("Find navigates saved occurrences inside one collapsed call and follows only changed output", async () => {
  jest.useFakeTimers()
  const scans: TranscriptFindRequest[] = []
  const mounted = mountToolGroup([], undefined, true, false, undefined, { queries: {
    transcriptFind({ request }) {
      scans.push(request)
      return { blockCount: 12, openFromBlockIndex: 11, more: false, matches: request.fromBlockIndex ? [] : ["item1", "item2"].map((match, occurrence) => ({
        blockId: "tool:call#2", blockIndex: 2, occurrence, context: { before: "", match, after: "", offset: occurrence * 6 },
      })) }
    },
  } })
  try {
    const input = mounted.elements().find(node => node.tag === "input")!
    const bar = mounted.elements().find(node => node.properties.role === "search")!
    const type = (value: string) => {
      const handler = input.properties.onInput
      if (typeof handler !== "function") throw new Error("No search input")
      handler({ currentTarget: { value } })
    }
    const tap = (label: string) => {
      const click = mounted.elements().find(node => (node.properties["aria-label"] ?? node.children[0]?.text) === label)?.properties.onClick
      if (typeof click !== "function") throw new Error(`Missing ${label}`)
      click()
    }
    const press = (key: string, altKey = false) => {
      const handler = bar.properties.onKeyDown
      if (typeof handler !== "function") throw new Error("Missing Find keyboard control")
      handler({ key, altKey, target: input, preventDefault() {} })
    }
    tap("Each match")
    tap("Regular expression")
    type("(")
    await settle()
    expect(mounted.text()).toContain("Bad pattern")
    expect(scans).toHaveLength(0)
    press("c", true)
    type("item\\d")
    await settle()
    expect(scans).toEqual([{ pattern: "item\\d", regex: true, matchCase: true, includeThinking: true, includeContext: true, fromBlockIndex: 0 }])
    expect(mounted.text()).toContain("0/2")
    tap("Previous match")
    await settle()
    expect(mounted.watchRequests()).toEqual(["tool:call#2"])
    const tool = { kind: "tool", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "ls" }, timestamp: 1, status: "completed" } as const
    mounted.publish({ blocks: [{ ...tool, id: "other" }, { ...tool, id: "call#2", content: `${"line\n".repeat(40)}item1 item2` }], startBlockIndex: 1 })
    mounted.frame()
    mounted.mutate()
    expect(mounted.groupOpen()).toBe(true)
    expect(mounted.text()).toContain("item1 item2")
    const mark = () => mounted.elements().find(node => node.tag === "mark")
    const highlighted = () => {
      const range = mounted.highlights.get("flywheel-find")?.values().next().value
      return range?.startContainer?.textContent.slice(range.startOffset, range.endOffset)
    }
    expect(highlighted()).toBe("item2")
    expect(mark()).toBeUndefined()
    expect(mounted.text()).toContain("2/2")
    press("Enter")
    await settle()
    mounted.mutate()
    expect(highlighted()).toBe("item1")
    expect(mark()).toBeUndefined()
    mounted.transcriptChange({ kind: "deltas", replaced: [], structural: false, streamingChanged: true })
    mounted.transcriptChange({ kind: "status" })
    await settle()
    expect(scans.map(scan => scan.fromBlockIndex)).toEqual([0, 11])
    expect(mounted.text()).toContain("1/2")
    expect(mounted.elements().includes(input)).toBe(true)
    type("")
    expect(highlighted()).toBeUndefined()
    mounted.toggle()
    expect(mounted.groupOpen()).toBe(false)
    type("item\\d")
    await settle()
    tap("Next match")
    await settle()
    mounted.mutate()
    expect(highlighted()).toBe("item1")
    expect(mark()).toBeUndefined()
    type("")
    mounted.toggle()
    const command = { ...tool, id: "call#2", content: "line", contentOmittedLines: 1 }
    mounted.publish({ blocks: [{ ...tool, id: "other", content: "other output" }, command] })
    expect(mounted.groupOpen()).toBe(false)
    type("item\\d")
    await settle()
    tap("Next match")
    await settle()
    mounted.mutate()
    expect(mounted.groupOpen()).toBe(true)
    expect(mounted.hydrationRequests).toEqual(["call#2"])
    expect(mark()?.children[0]?.text).toBe("item1")
    expect(mark()?.properties.scrolledIntoView).toEqual({ block: "center", behavior: "instant" })
    const body = mounted.elements().find(node => node.tag === "pre")
    expect(body).toBeDefined()
    mounted.mutate()
    mounted.publish({ bodies: { "call#2": { blockId: "tool:call#2", content: "line\nitem1 item2" } } })
    mounted.mutate()
    expect(mounted.elements().includes(body!)).toBe(true)
    expect(highlighted()).toBe("item1")
    expect(mounted.text()).not.toContain("other output")
    expect(mark()).toBeUndefined()
  } finally { mounted.dispose(); jest.useRealTimers() }
})
