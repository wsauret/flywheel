import { describe, expect, test } from "bun:test"
import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { createNestedAgentsFeed, nestedAgentWords, nestedClockRuns, nestedTally, type NestedAgents } from "../../../../../src/protocol/client/work/nested-agents.js"

const row = (fields: Partial<BackgroundWorkRow> & Pick<BackgroundWorkRow, "id" | "status">): BackgroundWorkRow => ({
  kind: "command", title: fields.id, startedAtMs: 0, cardToolUseId: fields.id, ...fields,
})
const agent = (id: string, status: BackgroundWorkRow["status"], startedAtMs: number, fields: Partial<BackgroundWorkRow> = {}) =>
  row({ id, kind: "subagent", status, startedAtMs, ...fields })

const EXPLORER = { persona: "Explorer", model: "flash", effort: "low" }
const ADVISOR = { persona: "Advisor", model: "opus", effort: "low" }
const PARENT = agent("parent", "running", 0, { cardToolUseId: "launch" })
/** An agent of the family of \`PARENT\`, which started it unless the fields name another. */
const helper = (id: string, status: BackgroundWorkRow["status"], startedAtMs: number, fields: Partial<BackgroundWorkRow> = {}) =>
  agent(id, status, startedAtMs, { parentRowId: "parent", cardToolUseId: "launch", ...fields })

/** Each line as its rails, then a group's count, type and model, or an agent's id with a star when the line names its type itself. */
const drawn = (nested: NestedAgents | undefined) => nested?.lines.map((line) =>
  [...line.rails, line.kind === "group" ? `${line.count} ${line.persona} ${line.model}` : `${line.row.id}${!line.grouped && line.row.persona ? "*" : ""}`].join(" "))

function nestedOf(rows: readonly BackgroundWorkRow[]): NestedAgents | undefined {
  const feed = createNestedAgentsFeed()
  feed.publish([PARENT, ...rows])
  return feed.get("launch")
}

describe("the agents under a subagent", () => {
  test("agents that share type and model stand in one group, in the order of each first agent, and each level hangs from its own parent", () => {
    const nested = nestedOf([
      helper("late", "running", 6, EXPLORER), helper("advice", "completed", 3, ADVISOR), helper("first", "running", 2, EXPLORER),
      helper("deep", "failed", 5, { ...EXPLORER, parentRowId: "advice" }), helper("high", "running", 4, { ...EXPLORER, effort: "high" }),
      row({ id: "server", status: "running", parentRowId: "parent", cardToolUseId: "launch" }),
    ])
    expect(drawn(nested)).toEqual(["tee 2 Explorer flash low", "pass tee first", "pass elbow late", "tee advice*", "pass elbow deep*", "elbow high*"])
    expect(nested?.lines.map(({ opens }) => opens)).toEqual([true, false, false, true, false, false])
    expect(nestedOf([])).toBeUndefined()
  })

  test("a second agent of a type joins the first under a group line, which keeps the first one's key, and no end moves a line", () => {
    const feed = createNestedAgentsFeed()
    const [first, second] = [helper("first", "running", 1, EXPLORER), helper("second", "running", 2, EXPLORER)]
    feed.publish([PARENT, first])
    expect(drawn(feed.get("launch"))).toEqual(["elbow first*"])
    feed.publish([PARENT, first, second])
    const both = feed.get("launch")
    expect(drawn(both)).toEqual(["elbow 2 Explorer flash low", "none tee first", "none elbow second"])
    expect(both?.lines[1]?.key).toBe("first")
    feed.publish([{ ...PARENT, status: "completed" }, { ...first, status: "failed" }, { ...second, status: "completed" }])
    expect(drawn(feed.get("launch"))).toEqual(drawn(both))
    expect(feed.get("launch")?.lines[0]).toBe(both?.lines[0])
  })

  test("agents without a recorded type or model, and workflows, stand alone and show what they have", () => {
    const nested = nestedOf([
      helper("old", "completed", 1), helper("older", "completed", 2), helper("typed", "running", 3, { persona: "Explorer" }), helper("typed-too", "running", 4, { persona: "Explorer" }),
      helper("flow", "running", 5, { kind: "workflow", progress: { done: 1, total: 3, failed: 0, running: 1, active: ["Plan"] } }),
    ])
    expect(drawn(nested)).toEqual(["tee old", "tee older", "tee typed*", "tee typed-too*", "elbow flow"])
    // A workflow counts as one agent.
    expect(nested).toMatchObject({ working: 3, done: 2, failed: 0 })
    expect(nestedAgentWords({ row: helper("flow", "running", 5, { kind: "workflow" }), grouped: false }, 0)).toEqual({ mark: "running", goal: "flow", state: { text: "Running", failed: false } })
  })

  test("the tally counts agents at every depth and leaves out a count of zero", () => {
    const nested = nestedOf([
      helper("a", "running", 1, EXPLORER), helper("b", "waiting_on_parent", 2, ADVISOR), helper("c", "completed", 3, { ...EXPLORER, parentRowId: "a" }),
      helper("d", "failed", 4, { ...ADVISOR, parentRowId: "a" }), helper("e", "cancelled", 5, EXPLORER),
    ])
    if (nested === undefined) throw new Error("expected nested agents")
    expect(nestedTally(nested).map(({ text }) => text)).toEqual(["2 agents working", "1 done", "1 failed"])
    expect(nestedTally({ working: 1, done: 0, failed: 0 })).toEqual([{ text: "1 agent working", failed: false }])
  })

  test("an agent counts its time while it works, shows it alone once completed, and keeps the words of every other state", () => {
    const words = (status: BackgroundWorkRow["status"], fields: Partial<BackgroundWorkRow> = {}, now = 0) => {
      const { state, time } = nestedAgentWords({ row: helper("a", status, 1, fields), grouped: true }, now)
      return [state?.text, time?.text].filter((part) => part !== undefined).join(" · ")
    }
    expect(words("running", { activeTime: { recordedMs: 60_000, openedAtMs: 100_000 } }, 105_000)).toBe("1m 5s")
    expect(words("running", { activeTime: { recordedMs: 60_000 } }, 105_000)).toBe("1m 0s")
    expect(words("running")).toBe("Running")
    expect(words("completed", { durationMs: 65_000 })).toBe("1m 5s")
    expect(words("completed")).toBe("Completed")
    expect(words("failed", { durationMs: 41_000 })).toBe("Failed · 41s")
    expect(words("failed")).toBe("Failed")
    expect(words("waiting_on_parent", { activeTime: { recordedMs: 60_000, openedAtMs: 0 } }, 9_000)).toBe("Waiting on parent")
    expect(words("interrupted")).toBe("Interrupted")
    expect(words("cancelled", { durationMs: 41_000 })).toBe("Canceled by the parent")
  })

  test("the clock runs only for an agent that works in an open episode, and its room keeps one width within a minute", () => {
    const lines = (status: BackgroundWorkRow["status"], fields: Partial<BackgroundWorkRow>) => nestedOf([helper("a", status, 1, fields)])?.lines.map(nestedClockRuns)
    const open = { activeTime: { recordedMs: 0, openedAtMs: 0 } }
    expect([lines("running", open), lines("running", { activeTime: { recordedMs: 5 } }), lines("waiting_on_parent", open), lines("completed", { durationMs: 5 })]).toEqual([[true], [false], [false], [false]])
    const room = (now: number) => nestedAgentWords({ row: helper("a", "running", 1, open), grouped: true }, now).time?.room.length
    expect([room(1_000), room(59_000), room(61_000), room(119_000)]).toEqual([3, 3, 6, 6])
  })

  test("an agent states its type and model unless its group line does, and its goal in one line", () => {
    const words = (grouped: boolean, title = "Trace **A**\nand B") => nestedAgentWords({ row: helper("a", "waiting_on_parent", 1, { ...EXPLORER, title }), grouped }, 0)
    const state = { text: "Waiting on parent", failed: false }
    expect(words(false)).toEqual({ mark: "waiting", persona: "Explorer", goal: "Trace A", model: "flash low", state })
    expect(words(true, "---")).toEqual({ mark: "waiting", goal: "---", state })
  })

  test("a changed agent reaches only the line that it hangs under, among many subagents", () => {
    const LINES = 300
    const rows = Array.from({ length: LINES }, (_, at) => [
      agent(`parent-${at}`, "running", at * 2, { cardToolUseId: `launch-${at}` }),
      agent(`child-${at}`, "running", at * 2 + 1, { parentRowId: `parent-${at}`, cardToolUseId: `launch-${at}` }),
    ]).flat()
    const feed = createNestedAgentsFeed()
    feed.publish(rows)
    const told: string[] = []
    for (let at = 0; at < LINES; at++) feed.subscribe(`launch-${at}`, (nested) => { told.push(`${at} ${nested?.lines.map((line) => line.kind === "agent" ? `${line.row.id} ${line.row.status}` : "").join(" ")}`) })
    const held = feed.get("launch-8")
    // The patch of one row replaces that row in the held index.
    const settled = rows.with(15, { ...rows[15]!, status: "completed" })
    feed.publish(settled)
    expect(told.splice(0)).toEqual(["7 child-7 completed"])
    expect(feed.get("launch-8")).toBe(held)
    // The parent's own row is drawn from its card.
    feed.publish(settled.with(14, { ...rows[14]!, status: "failed" }))
    expect(told).toEqual([])
  })

  test("a publication reads only the family that changed and keeps the entries of its other agents", () => {
    const SIBLINGS = 20
    const readsOf = (lines: number) => {
      let reads = 0
      const counted = (source: BackgroundWorkRow) => new Proxy(source, { get: (target, key: keyof BackgroundWorkRow) => { reads += 1; return target[key] } })
      const rows = Array.from({ length: lines }, (_, line) => [
        agent(`parent-${line}`, "running", line, { cardToolUseId: `launch-${line}` }),
        ...Array.from({ length: SIBLINGS }, (_child, at) => agent(`child-${line}-${at}`, "running", lines + at, { parentRowId: `parent-${line}`, cardToolUseId: `launch-${line}` })),
      ]).flat().map(counted)
      const server = counted(row({ id: "server", status: "running" }))
      const feed = createNestedAgentsFeed()
      feed.publish([...rows, server])
      const before = feed.get("launch-1")!
      const readsDuring = (next: readonly BackgroundWorkRow[]) => { reads = 0; feed.publish(next); return reads }
      // The rows of the second line start after the first family, and its first child stands behind its parent.
      const changed = SIBLINGS + 2
      const settled = rows.with(changed, counted(agent("child-1-0", "completed", lines, { parentRowId: "parent-1", cardToolUseId: "launch-1" })))
      const nested = readsDuring([...settled, server])
      const after = feed.get("launch-1")!
      expect(after.done).toBe(1)
      expect(after.lines.filter((line, at) => line === before.lines[at])).toHaveLength(SIBLINGS - 1)
      return { nested, command: readsDuring([...settled, counted(row({ id: "server", status: "completed" }))]) }
    }
    const few = readsOf(3)
    expect(readsOf(300)).toEqual(few)
    // Only whether the row that left and the row that came are agents.
    expect(few.command).toBe(2)
  })

  test("the feed holds what a fresh one reads after rows arrive before their parent, move, change their order, and leave", () => {
    const [parent, first, deep] = [agent("parent", "running", 1, { cardToolUseId: "launch" }), agent("first", "running", 2, { parentRowId: "parent", cardToolUseId: "launch" }), agent("deep", "running", 3, { parentRowId: "first", cardToolUseId: "launch" })]
    const [other, child] = [agent("other", "running", 4, { cardToolUseId: "launch-2" }), agent("child", "running", 5, { parentRowId: "other", cardToolUseId: "launch-2" })]
    const publications: readonly (readonly [readonly BackgroundWorkRow[], launch: readonly string[] | undefined, second: readonly string[] | undefined])[] = [
      [[deep], undefined, undefined],
      [[deep, first, other, child], ["elbow deep"], ["elbow child"]],
      [[deep, first, other, child, parent], ["elbow first", "none elbow deep"], ["elbow child"]],
      [[{ ...deep, parentRowId: "parent" }, first, other, child, parent], ["tee first", "elbow deep"], ["elbow child"]],
      [[{ ...deep, parentRowId: "other", cardToolUseId: "launch-2" }, first, other, child, parent], ["elbow first"], ["tee deep", "elbow child"]],
      [[first, other, parent], ["elbow first"], undefined],
      [[], undefined, undefined],
    ]
    const advanced = createNestedAgentsFeed()
    const told: string[] = []
    for (const line of ["launch", "launch-2"]) advanced.subscribe(line, (nested) => { told.push(`${line} ${nested?.lines.length ?? 0}`) })
    for (const [rows, launch, second] of publications) {
      const fresh = createNestedAgentsFeed()
      fresh.publish(rows)
      advanced.publish(rows)
      for (const feed of [fresh, advanced]) expect([drawn(feed.get("launch")), drawn(feed.get("launch-2"))]).toEqual([launch && [...launch], second && [...second]])
    }
    expect(told).toEqual(["launch 1", "launch-2 1", "launch 2", "launch 2", "launch 1", "launch-2 2", "launch-2 0", "launch 0"])
  })
})
