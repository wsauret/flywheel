import { describe, expect, jest, test } from "bun:test"
import { Schema } from "effect"
import type { AttachedRuntimeClient, FrontendEvent } from "../../../../../src/protocol/runtime/app-service-types.js"
import { backgroundCursor, SessionBackgroundWorkResultSchema, type BackgroundPatchPayload, type BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import {
  agentRowWords,
  agentsHeader,
  agentsList,
  backgroundIndexState,
  commandRowWords,
  commandsList,
  createNestedAgentsFeed,
  createBackgroundIndexReadings,
  nestedAgentWords,
  runningCommandCount,
  stopBackgroundRow,
  type HeldBackgroundIndex,
} from "../../../../../src/protocol/client/work/background-index.js"
import type { RuntimeRoleAssignmentEntry } from "../../../../../src/protocol/auth/role-protocol-types.js"
import { fakeLanes, LANE_BREAK } from "../../../../helpers/fake-lanes.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"

const row = (fields: Partial<BackgroundWorkRow> & Pick<BackgroundWorkRow, "id" | "status">): BackgroundWorkRow => ({
  kind: "command", title: fields.id, startedAtMs: 0, cardToolUseId: fields.id, ...fields,
})

/** A finished workflow whose subagent waits on it, a running command, and a
 *  finished command, in the index's order. */
const ROWS: readonly BackgroundWorkRow[] = [
  row({ id: "workflow", kind: "workflow", status: "completed", startedAtMs: 100, target: { kind: "workflow", workflowId: "workflow" }, cardToolUseId: "toolu_workflow" }),
  row({ id: "reviewer", kind: "subagent", status: "waiting_on_parent", startedAtMs: 400, target: { kind: "session", sessionId: "reviewer" }, parentRowId: "workflow", cardToolUseId: "toolu_workflow", stop: { sessionId: "workflow", toolUseId: "toolu_reviewer" } }),
  row({ id: "explorer", kind: "subagent", status: "failed", startedAtMs: 500, target: { kind: "session", sessionId: "explorer" }, parentRowId: "reviewer", cardToolUseId: "toolu_workflow" }),
  row({ id: "server", status: "running", startedAtMs: 200, stop: { sessionId: "chat", toolUseId: "server" } }),
  row({ id: "test", status: "failed", startedAtMs: 300, exitCode: 2, durationMs: 1_500 }),
]
/** The runtime answers the rows in no stated order. */
const SHUFFLED: readonly BackgroundWorkRow[] = [ROWS[4]!, ROWS[2]!, ROWS[3]!, ROWS[1]!, ROWS[0]!]

describe("background index rows", () => {
  test("round-trips typed workflow and session destinations without a workflow session alias", () => {
    const result = Schema.decodeUnknownSync(SessionBackgroundWorkResultSchema, { onExcessProperty: "error" })(JSON.parse(JSON.stringify({ snapshotPosition: 4, rows: ROWS })))
    expect(result.rows[0]?.target).toEqual({ kind: "workflow", workflowId: "workflow" })
    expect(result.rows[2]?.cardToolUseId).toBe("toolu_workflow")
    expect(result.rows[1]?.target).toEqual({ kind: "session", sessionId: "reviewer" })
    expect(result.rows.every(entry => !("sessionId" in entry))).toBe(true)
  })
  /** The Agents tab as each group with its count and rows, a row as its rails and its id. */
  const groups = (rows: readonly BackgroundWorkRow[], showAll = false) => agentsList(rows, showAll).groups
    .map((group) => [`${group.label} ${group.count}`, ...group.entries.map(({ row: { id }, rails }) => [...rails, id].join(" "))])
  const agent = (id: string, status: BackgroundWorkRow["status"], startedAtMs: number, fields: Partial<BackgroundWorkRow> = {}) =>
    row({ id, kind: "subagent", status, startedAtMs, ...fields })

  const header = (rows: readonly BackgroundWorkRow[]) => agentsHeader({ status: "ready", rows })

  test("each state has its group, empty groups are hidden, and commands are in the Commands tab alone", () => {
    const states = [
      agent("runs", "running", 1), agent("waits", "waiting_on_parent", 2), agent("broke", "failed", 3), agent("cut", "interrupted", 4), agent("half", "partial", 5),
      agent("ready", "completed", 6), agent("person", "stopped", 7), agent("parent", "cancelled", 8), row({ id: "server", status: "running" }),
    ]
    expect(groups(states)).toEqual([
      ["Working 2", "runs", "waits"], ["Failed 1", "broke"], ["Unfinished 2", "cut", "half"], ["Finished 3", "parent", "person", "ready"],
    ])
    expect(agentsList(states, false).count).toBe(8)
    expect(groups([states[2]!, states[8]!])).toEqual([["Failed 1", "broke"]])
    expect(agentsList([states[8]!], false)).toEqual({ groups: [], count: 0 })
  })

  test("a family stands whole in the first group of its members, whose counts take only rows in that state, and the header counts what Working counts", () => {
    // The finished workflow of ROWS holds a waiting child, and that child a failed one.
    expect(groups(SHUFFLED)).toEqual([["Working 1", "workflow", "elbow reviewer", "none elbow explorer"]])
    expect(header(SHUFFLED)).toEqual({ working: 1, label: "1 working" })
    const rows = [
      agent("done-parent", "completed", 1), agent("failed-child", "failed", 2, { parentRowId: "done-parent" }),
      agent("cut", "interrupted", 3), agent("deep-root", "running", 4), agent("first", "completed", 5, { parentRowId: "deep-root" }),
      agent("nested", "running", 6, { parentRowId: "first" }), agent("last", "completed", 7, { parentRowId: "deep-root" }),
    ]
    expect(groups(rows)).toEqual([
      ["Working 2", "deep-root", "tee first", "pass elbow nested", "elbow last"], ["Failed 1", "done-parent", "elbow failed-child"], ["Unfinished 1", "cut"],
    ])
    expect(agentsList(rows, false).groups[0]!.entries.map(({ opens }) => opens)).toEqual([true, true, false, false])
    expect(header(rows)?.working).toBe(2)
    expect(header([rows[0]!, ROWS[3]!])).toEqual({ working: 0, label: "Agents" })
    expect(header([ROWS[3]!])).toBeUndefined()
    expect(agentsHeader({ status: "ready", rows: [] }, undefined, true)?.label).toBe("Agents")
    const overview = Schema.decodeUnknownSync(SessionBackgroundWorkResultSchema, { onExcessProperty: "error" })({
      snapshotPosition: 3, rows: [], pullRequests: [{ label: "acme/app#5", url: "https://github.com/acme/app/pull/5", source: "Mentioned" }],
    })
    expect(agentsHeader({ status: "ready", ...overview })?.label).toBe("Agents")
    // The count of the session before stays, marked, until the index of the next one is read.
    expect(agentsHeader({ status: "loading" }, header(rows))).toEqual({ working: 2, label: "2 working", updating: true })
    expect(agentsHeader({ status: "loading" })).toBeUndefined()
    expect(agentsHeader({ status: "error", error: "busy", rows }, { working: 9, label: "9 working" })?.working).toBe(2)
  })

  test("Finished shows its newest families first and folds a long group, which one control shows whole", () => {
    const rows = [...Array.from({ length: 7 }, (_, index) => agent(`done-${index}`, "completed", index)), agent("child", "completed", 20, { parentRowId: "done-6" })]
    expect(groups(rows)).toEqual([["Finished 8", "done-6", "elbow child", "done-5", "done-4", "done-3", "done-2"]])
    expect(agentsList(rows, false).groups[0]?.more).toEqual({ label: "Show all 8", shown: false })
    expect(groups(rows, true)[0]).toHaveLength(9)
    expect(agentsList(rows, true).groups[0]?.more).toEqual({ label: "Show fewer", shown: true })
    expect(agentsList(rows.slice(0, 5), false).groups[0]?.more).toBeUndefined()
  })

  test("rows that start together order by id, and a row whose parent row is missing is a root", () => {
    expect(groups([agent("b", "running", 10), agent("orphan", "running", 5, { parentRowId: "gone" }), agent("a", "running", 10)])).toEqual([["Working 3", "orphan", "a", "b"]])
  })

  /** The Commands tab as each group with its count, its rows and its control. */
  const commandGroups = (...list: Parameters<typeof commandsList>) => commandsList(...list).groups
    .map(({ label, count, entries, more }) => [`${label} ${count}`, ...entries.map(({ id }) => id), ...(more === undefined ? [] : [`[${more.label}]`])])

  test("Commands shows the running ones in start order, then every one that ended with the newest first, at every depth", () => {
    const ended = (["completed", "stopped", "cancelled", "ended"] as const).map((status, index) => row({ id: status, status, startedAtMs: 310 + index }))
    const rows = [row({ id: "late", status: "running", startedAtMs: 900, parentRowId: "reviewer" }), ...ended, ...SHUFFLED]
    expect(commandGroups(rows)).toEqual([["Working 2", "server", "late"], ["Finished 5", "ended", "cancelled", "stopped", "completed", "test"]])
    expect(commandsList(rows).count).toBe(7)
    expect(commandGroups([ROWS[4]!])).toEqual([["Finished 1", "test"]])
    expect(commandsList([ROWS[0]!])).toEqual({ groups: [], count: 0 })
    expect(runningCommandCount({ status: "ready", rows })).toBe(2)
    expect(runningCommandCount({ status: "error", error: "late", rows: ROWS })).toBe(1)
  })

  test("a limited Commands tab leaves out the oldest finished ones but none that runs or is kept, and its control ends Finished", () => {
    const rows = [...Array.from({ length: 5 }, (_, index) => row({ id: `done-${index}`, status: "completed", startedAtMs: index })), row({ id: "a", status: "running", startedAtMs: 8 }), row({ id: "b", status: "running", startedAtMs: 9 })]
    const limited = (limit: number, showAll = false, kept?: string) => commandGroups(rows, { limit, showAll, keeps: (id) => id === kept })
    const all = ["done-4", "done-3", "done-2", "done-1", "done-0"]
    expect(limited(4)).toEqual([["Working 2", "a", "b"], ["Finished 5", "done-4", "done-3", "[Show 3 older commands]"]])
    expect(limited(4, false, "done-0")[1]).toEqual(["Finished 5", "done-4", "done-3", "done-0", "[Show 2 older commands]"])
    expect(limited(6)[1]?.at(-1)).toBe("[Show 1 older command]")
    expect(limited(1)).toEqual([["Working 2", "a", "b"], ["Finished 5", "[Show 5 older commands]"]])
    expect(limited(4, true)[1]).toEqual(["Finished 5", ...all, "[Show fewer]"])
    expect(limited(7)[1]).toEqual(["Finished 5", ...all])
  })

  test("a command states its status, its exit code and its duration, and a stopped one no exit code", () => {
    expect([ROWS[3]!, ROWS[4]!].map((command) => commandRowWords(command).detail)).toEqual(["Running", "Failed · exit 2 · 1.5s"])
    // A command that traps the stop signal still exits with a code, and Windows termination always exits 1: neither is the command's outcome.
    expect(commandRowWords(row({ id: "dev", status: "stopped", exitCode: 1, durationMs: 195_000 })).detail).toBe("Stopped · 3m 15s")
    expect(commandRowWords(row({ id: "build", status: "cancelled", exitCode: 143, durationMs: 1_500 })).detail).toBe("Canceled · 1.5s")
    expect(commandRowWords(row({ id: "watch", status: "completed", exitCode: 0, durationMs: 1_500, watch: true })).detail).toBe("Completed · watch · exit 0 · 1.5s")
    expect(commandRowWords(row({ id: "lost", status: "ended" })).detail).toBe("Ended")
  })

  test("a subagent states its state in words, or how long it worked in the whole seconds of its card once it completed, its persona and its model", () => {
    const words = (status: BackgroundWorkRow["status"], fields: Partial<BackgroundWorkRow> = {}) => agentRowWords(agent("reviewer", status, 0, fields))
    expect(words("running", { persona: "Explorer", model: "gpt-6", effort: "high" })).toEqual({ mark: "running", kind: "Subagent", persona: "Explorer", state: "Running", plain: true, model: "gpt-6 high" })
    expect(words("waiting_on_parent")).toEqual({ mark: "waiting", kind: "Subagent", state: "Waiting on parent", plain: false })
    expect(words("completed", { durationMs: 451_000 }).state).toBe("7m 31s")
    // A person stops a command but cancels a child, whose run ends for its parent.
    expect((["completed", "failed", "partial", "interrupted", "stopped", "cancelled"] as const).map((status) => words(status, status === "completed" || status === "interrupted" ? {} : { durationMs: 1_500 }).state))
      .toEqual(["Completed", "Failed · 1s", "Partial · 1s", "Interrupted", "Canceled · 1s", "Canceled by the parent · 1s"])
  })

  test("a running child names the model that serves it now, and fast only while it runs fast", () => {
    const child = row({ id: "reviewer", kind: "subagent", status: "running", model: "launch-model", effort: "low" })
    const reading = (selection: RuntimeRoleAssignmentEntry) => ({ assignments: {}, serving: { slot: { kind: "role" as const, roleId: "chat" }, selection } })
    const model = (roles: Parameters<typeof agentRowWords>[1]) => agentRowWords(child, roles).model
    expect(model(undefined)).toBe("launch-model low")
    expect(model(reading({ model: "gpt-6", effort: "high", speed: "fast", runsFast: true }))).toBe("gpt-6 high fast")
    // A saved Fast that the serving route does not offer never shows.
    expect(model(reading({ model: "gpt-6", effort: "high", speed: "fast" }))).toBe("gpt-6 high")
    // The effort that the child was launched with never shows beside a model that takes none.
    expect(model(reading({ model: "plain" }))).toBe("plain")
  })

  test("a workflow states its progress and failures, names its running agents only while it runs, and counts names past three", () => {
    const progress = (active: readonly string[]) => ({ done: 3, total: 12, failed: 1, running: active.length, active })
    const workflow = (status: BackgroundWorkRow["status"], active: readonly string[] = []) => row({ id: "workflow", kind: "workflow", status, progress: progress(active) })
    expect(agentRowWords(workflow("running", ["Rows", "Header"]))).toEqual({ mark: "running", kind: "Workflow", state: "3 of 12 done", plain: false, failed: "1 failed", active: "Rows, Header running", parts: ["done", "done", "done", "failed", "running", "running", "waiting", "waiting", "waiting", "waiting", "waiting", "waiting"] })
    expect(agentRowWords(workflow("running", ["Plan", "Review", "Test", "Ship", "Notify"])).active).toBe("Plan, Review, Test +2 more running")
    // An interrupt holds the agents it cut: an interrupted workflow names none as running.
    expect(agentRowWords(workflow("interrupted", ["Rows"]))).toEqual({ mark: "held", kind: "Workflow", state: "Interrupted · 3 of 12 done", plain: false, failed: "1 failed" })
    expect(agentRowWords(workflow("failed")).state).toBe("3 of 12 done")
    expect(agentRowWords(row({ id: "w", kind: "workflow", status: "failed", progress: { ...progress([]), failed: 0 } })).state).toBe("Failed · 3 of 12 done")
    expect(agentRowWords(row({ id: "w", kind: "workflow", status: "cancelled" })).state).toBe("Canceled by the parent")
    expect(Schema.decodeUnknownSync(SessionBackgroundWorkResultSchema, { onExcessProperty: "error" })({ snapshotPosition: 1, rows: [workflow("running", ["Rows"])] }).rows[0]?.progress?.active).toEqual(["Rows"])
  })

  test("a running workflow has one part for each unit, also when a failed agent of a list counts as done", () => {
    const bar = (done: number, failed: number, running: number, doneFailed?: number) => agentRowWords(row({ id: "w", kind: "workflow", status: "running", progress: { done, total: 5, failed, running, active: [], ...(doneFailed === undefined ? {} : { doneFailed }) } })).parts?.map((part) => part[0]).join("")
    // One listed failure beside pending work, one failure outside a list, both at once, and a list that ended.
    expect([bar(2, 1, 1, 1), bar(2, 1, 1), bar(2, 2, 0, 1), bar(5, 2, 0, 2), bar(0, 0, 0)]).toEqual(["dfrww", "ddfrw", "dffww", "dddff", "wwwww"])
  })

  test("the agents under each subagent hang from the call that launched it, at every depth and in start order, and commands do not", () => {
    const feed = createNestedAgentsFeed()
    feed.publish([
      agent("deep", "failed", 5, { parentRowId: "first", cardToolUseId: "launch" }), agent("second", "completed", 6, { parentRowId: "parent", cardToolUseId: "launch" }),
      agent("parent", "running", 1, { cardToolUseId: "launch" }), agent("first", "running", 3, { parentRowId: "parent", cardToolUseId: "launch" }),
      agent("alone", "running", 2), row({ id: "server", status: "running", parentRowId: "parent", cardToolUseId: "launch" }),
    ])
    expect(feed.get("launch")?.map(({ row: { id }, rails }) => [...rails, id].join(" "))).toEqual(["tee first", "pass elbow deep", "elbow second"])
    expect(feed.get("alone")).toBeUndefined()
  })

  test("a nested agent states its goal in one line, and how long it ran once it completed, else its state in words", () => {
    expect(nestedAgentWords(agent("a", "completed", 1, { durationMs: 65_000 }))).toEqual({ mark: "done", goal: "a", fact: "1m 5s", failed: false })
    expect(nestedAgentWords(agent("a", "waiting_on_parent", 1, { durationMs: 65_000 }))).toEqual({ mark: "waiting", goal: "a", fact: "Waiting on parent", failed: false })
    expect(nestedAgentWords(agent("a", "failed", 1))).toEqual({ mark: "failed", goal: "a", fact: "Failed", failed: true })
    const goal = (title: string) => nestedAgentWords(agent("a", "running", 1, { title })).goal
    // The title is the description of the launch, which can hold Markdown and line breaks.
    expect([goal("Trace **A**\nand B"), goal("---")]).toEqual(["Trace A", "---"])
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
    for (let at = 0; at < LINES; at++) feed.subscribe(`launch-${at}`, (nested) => { told.push(`${at} ${nested?.map(({ row: { id, status } }) => `${id} ${status}`).join(" ")}`) })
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
      expect(after[0]?.row.status).toBe("completed")
      expect(after.filter((entry, at) => entry === before[at])).toHaveLength(SIBLINGS - 1)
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
    for (const line of ["launch", "launch-2"]) advanced.subscribe(line, (nested) => { told.push(`${line} ${nested?.length ?? 0}`) })
    const drawn = (feed: Pick<typeof advanced, "get">, line: string) => feed.get(line)?.map(({ row: { id }, rails }) => [...rails, id].join(" "))
    for (const [rows, launch, second] of publications) {
      const fresh = createNestedAgentsFeed()
      fresh.publish(rows)
      advanced.publish(rows)
      for (const feed of [fresh, advanced]) expect([drawn(feed, "launch"), drawn(feed, "launch-2")]).toEqual([launch && [...launch], second && [...second]])
    }
    expect(told).toEqual(["launch 1", "launch-2 1", "launch 2", "launch 2", "launch 1", "launch-2 2", "launch-2 0", "launch 0"])
  })

  test("Stop asks nothing of a row that admits none, and ends the row's launching call", async () => {
    const sent: unknown[] = []
    const client: Pick<AttachedRuntimeClient, "dispatch"> = { dispatch: runtimeDispatch({ "background.terminate": async (mutation) => { sent.push(mutation); return { ok: true } } }) }

    expect(await stopBackgroundRow(client, ROWS[4]!)).toBe(false)
    expect(await stopBackgroundRow(client, ROWS[1]!)).toBe(true)
    expect(sent).toEqual([{ type: "background.terminate", sessionId: "workflow", toolUseId: "toolu_reviewer" }])
    const refusing: Pick<AttachedRuntimeClient, "dispatch"> = { dispatch: runtimeDispatch({ "background.terminate": async () => ({ ok: false, error: "Cancellation was not confirmed." }) }) }
    await expect(stopBackgroundRow(refusing, ROWS[1]!)).rejects.toThrow("Cancellation was not confirmed.")
  })
})

describe("background index readings", () => {
  /** `gated` holds each read until the test settles it through `reads`. */
  function runtime(options: { readonly fail?: () => Error | undefined; readonly gated?: boolean } = {}) {
    const lanes = fakeLanes()
    const listeners = new Set<(event: FrontendEvent) => void>()
    const queries: unknown[] = []
    const reads: PromiseWithResolvers<void>[] = []
    const released: unknown[] = []
    let rows: readonly BackgroundWorkRow[] = [ROWS[3]!]
    let position = 1
    const query = runtimeQuery({ sessionBackgroundWork: async (request) => {
      queries.push(request)
      if (options.gated) {
        const gate = Promise.withResolvers<void>()
        reads.push(gate)
        await gate.promise
      }
      const failure = options.fail?.()
      if (failure) throw failure
      return { snapshotPosition: position, rows }
    } })
    const counter = countStateRequests({ query })
    const client: Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe" | "onLane"> = {
      query: (request) => counter.reader.query(request),
      dispatch: runtimeDispatch({ "background.release": async (mutation) => { released.push(mutation); return { ok: true } } }),
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      onLane: lanes.onLane,
    }
    const held = new Map<string, HeldBackgroundIndex>()
    const readings = createBackgroundIndexReadings({
      client,
      admits: (sessionId) => sessionId === "chat",
      views: {
        get: (sessionId) => held.get(sessionId),
        set: (sessionId, view) => { held.set(sessionId, view) },
        delete: (sessionId) => { held.delete(sessionId) },
        keys: () => held.keys(),
      },
    })
    const settle = async () => { for (let turn = 0; turn < 8; turn++) await Promise.resolve() }
    const publish = async (sessionId: string, payload: BackgroundPatchPayload | { readonly kind: "runtime.invalidate"; readonly reason: "overflow" }, step = 1): Promise<void> => {
      const prevPosition = position
      position += step
      for (const listener of listeners) listener({ type: "patch", patch: { cursor: backgroundCursor(sessionId), position, prevPosition: payload.kind === "runtime.invalidate" ? position - 1 : prevPosition, payload } })
      await settle()
    }
    return {
      readings, queries, reads, released, lanes, counter, settle,
      state: (sessionId: string) => backgroundIndexState(held.get(sessionId)),
      setRows(next: readonly BackgroundWorkRow[]) { rows = next },
      publish: (event: FrontendEvent) => { for (const listener of listeners) listener(event) },
      links: (payload: Extract<BackgroundPatchPayload, { kind: "background.links.updated" }>) => publish("chat", payload),
      updated: (sessionId: string, updated: BackgroundWorkRow) => publish(sessionId, { kind: "background.row.updated", row: updated }),
      removed: (sessionId: string, rowId: string) => publish(sessionId, { kind: "background.row.removed", rowId }),
      /** A patch was dropped at the bus limit, and its overflow invalidation follows it on the cursor. */
      overflowed: (sessionId: string) => publish(sessionId, { kind: "runtime.invalidate", reason: "overflow" }, 2),
    }
  }

  test("following reads once, patches need no reread, and disposal releases the follow", async () => {
    const server = runtime()
    expect(server.state("chat")).toEqual({ status: "loading" })
    server.readings.ensure(["chat"])
    await server.settle()
    expect(server.queries).toEqual([{ type: "sessionBackgroundWork", sessionId: "chat" }])
    expect(server.state("chat")).toEqual({ status: "ready", rows: [ROWS[3]!] })
    server.counter.take()

    const finished = { ...ROWS[3]!, status: "completed" as const, durationMs: 2_000 }
    const pullRequests = [{ label: "acme/app#1", source: "Mentioned", url: "https://github.com/acme/app/pull/1" }] as const
    await server.links({ kind: "background.links.updated", pullRequests })
    await server.updated("chat", finished)
    expect(server.state("chat")).toEqual({ status: "ready", rows: [finished], pullRequests })
    await server.links({ kind: "background.links.updated" })
    await server.updated("chat", ROWS[4]!)
    expect(server.state("chat")).toEqual({ status: "ready", rows: [finished, ROWS[4]!] })
    await server.removed("chat", "server")
    expect(server.state("chat")).toEqual({ status: "ready", rows: [ROWS[4]!] })

    await server.updated("other-chat", ROWS[0]!)
    expect(server.readings.sessionIds()).toEqual(["chat"])
    expect(server.counter.take()).toEqual([])
    server.readings.dispose()
    await server.settle()
    expect(server.released).toEqual([{ type: "background.release", sessionId: "chat" }])
  })

  test("a failed read states the error and keeps the rows held, and the read is retried with backoff", async () => {
    jest.useFakeTimers()
    let failure: Error | undefined
    const server = runtime({ fail: () => failure })
    try {
      server.readings.ensure(["chat"])
      await server.settle()
      failure = new Error("index build failed")
      await server.overflowed("chat")
      expect(server.state("chat")).toEqual({ status: "error", error: "index build failed", rows: [ROWS[3]!] })

      failure = undefined
      server.setRows(ROWS)
      jest.runOnlyPendingTimers()
      await server.settle()
      expect(server.state("chat")).toEqual({ status: "ready", rows: ROWS })
      expect(server.queries).toHaveLength(3)
    } finally {
      server.readings.dispose()
      jest.useRealTimers()
    }
  })

  test("a retired session releases its follow once its last read settled, unless it is followed again, and a retired read that fails late never replaces newer rows", async () => {
    const failures: Error[] = []
    const server = runtime({ gated: true, fail: () => failures[0] })
    server.readings.ensure(["chat"])
    await server.settle()
    server.readings.retire("chat")
    server.readings.ensure(["chat"])
    await server.settle()
    expect(server.reads).toHaveLength(2)

    server.reads[1]!.resolve()
    await server.settle()
    expect(server.state("chat")).toEqual({ status: "ready", rows: [ROWS[3]!] })
    failures.push(new Error("the released index failed to build"))
    server.reads[0]!.resolve()
    await server.settle()
    expect(server.state("chat")).toEqual({ status: "ready", rows: [ROWS[3]!] })
    expect(server.released).toEqual([])

    server.readings.retire("chat")
    await server.settle()
    expect(server.released).toEqual([{ type: "background.release", sessionId: "chat" }])
    server.readings.dispose()
  })

  test("a lane break keeps the rows held and the next lane reads once", async () => {
    const server = runtime()
    server.readings.ensure(["chat"])
    await server.settle()
    server.counter.take()

    server.lanes.end()
    server.publish(LANE_BREAK)
    await server.settle()
    expect(server.state("chat")).toEqual({ status: "ready", rows: [ROWS[3]!] })
    expect(server.counter.take()).toEqual([])

    server.setRows(ROWS)
    server.lanes.open()
    await server.settle()
    expect(server.counter.take()).toHaveLength(1)
    expect(server.state("chat")).toEqual({ status: "ready", rows: ROWS })
    server.readings.dispose()
  })

  test("an overflow invalidation of the cursor reads the index again", async () => {
    const server = runtime()
    server.readings.ensure(["chat"])
    await server.settle()
    server.counter.take()

    server.setRows(ROWS)
    const pullRequests = [{ label: "acme/app#1", source: "Mentioned", url: "https://github.com/acme/app/pull/1" }] as const
    await server.links({ kind: "background.links.updated", pullRequests })
    await server.overflowed("chat")
    expect(server.state("chat")).toMatchObject({ pullRequests })
    await server.links({ kind: "background.links.updated", pullRequests: [] })
    expect(server.counter.take().map((request) => request.method)).toEqual(["query"])
    expect(server.state("chat")).toEqual({ status: "ready", rows: ROWS, pullRequests: [] })
    server.readings.dispose()
  })
})
