import { describe, expect, it } from "bun:test"
import { INITIALIZING_DESCRIPTION, type AgentGroupBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { subagentHeader, subagentLine } from "../../../../../src/protocol/client/work/subagent-line.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { childCardStatus, subagentCardControls } from "../../../../../src/protocol/client/work/session-controls.js"

const base: Omit<AgentGroupBlock, "status"> = {
  kind: "agentGroup", containerKind: "subagent", id: "child", toolUseId: "dispatch",
  label: "Explorer", description: "Trace `the` *issue*", model: "model high",
  children: [], totalToolCount: 3, totalTokens: 900, timestamp: 1, duration: 2000,
}

describe("subagent line", () => {
  it.each([
    ["active", "running", { kind: "activity", tool: "Read", text: "a.ts" }, undefined],
    ["queued", "waiting", { kind: "state", text: "Queued" }, undefined],
    ["completed", "done", { kind: "state", text: "Fixed the issue" }, undefined],
    ["partial", "held", { kind: "state", text: "Partial" }, "Fixed the issue"],
    ["interrupted", "held", { kind: "state", text: "Interrupted" }, undefined],
    ["stopped", "ended", { kind: "state", text: "Canceled" }, undefined],
    ["cancelled", "ended", { kind: "state", text: "Canceled by the parent" }, undefined],
  ] as const)("gives %s one mark and one fact, and a quiet line only when it has more to say", (status, mark, fact, quiet) => {
    const line = subagentLine({ ...base, status, activity: { name: "Read", detail: "a.ts" }, summary: "**Fixed** [the](https://example.org) `issue`" }, { activity: "executing_tools", waitingOn: undefined })
    expect(line).toEqual({ mark, goal: "Trace the issue", fact, ...(quiet === undefined ? {} : { quiet: { text: quiet } }) })
  })

  it.each([
    ["Checked __init__ in src/**/*.ts and src/**/*.js", "Checked __init__ in src/**/*.ts and src/**/*.js"],
    ["\n---\n\n```ts\nconst n = a * b * c\n```", "const n = a * b * c"],
  ])("keeps code literal in what a partial agent handed over: %s", (summary, text) => {
    expect(subagentLine({ ...base, status: "partial", summary }, undefined).quiet?.text).toBe(text)
  })

  it.each([
    ["person", "Interrupted by you"], ["agent", "Interrupted by the parent"], ["runtime", "Interrupted by Flywheel"],
  ] as const)("names the %s who interrupted the child", (pausedBy, text) => {
    expect(subagentLine({ ...base, status: "paused", pausedBy }, undefined)).toMatchObject({ mark: "held", fact: { kind: "state", text: "Interrupted" }, quiet: { text } })
  })

  it.each([
    ["unexpected_exit", "Interrupted by an unexpected exit"], ["resumed", "Resumed"],
  ] as const)("says why a run that nobody interrupted ended: %s", (interruption, text) => {
    expect(subagentLine({ ...base, status: "interrupted", interruption }, undefined)).toEqual({ mark: "held", goal: "Trace the issue", fact: { kind: "state", text: "Interrupted" }, quiet: { text } })
  })

  it("keeps the failure sentence separate from the quieter provider detail", () => {
    expect(subagentLine({ ...base, status: "error", failure: { title: "Failed", message: "Rate limited", guidance: "", detail: "429\nquota  exceeded" } }, undefined))
      .toEqual({ mark: "failed", goal: "Trace the issue", fact: { kind: "reason", text: "Failed" }, quiet: { text: "Rate limited", detail: "429 quota exceeded" } })
  })

  it("prioritizes a reply wait over the newest call", () => {
    expect(subagentLine({ ...base, status: "active", activeStartedAt: 5000, activity: { name: "Read", detail: "old.ts" } }, { waitingOn: "Waiting on parent" }))
      .toEqual({ mark: "waiting", goal: "Trace the issue", fact: { kind: "state", text: "Waiting on parent" } })
  })

  it("tallies its own agents in place of its step or result while one of them works, and keeps its mark", () => {
    const nested = { lines: [], working: 2, done: 1, failed: 1 }
    const child = { waitingOn: undefined, environmentLabel: "cloud" }
    const active: AgentGroupBlock = { ...base, status: "active", activity: { name: "Read", detail: "a.ts" } }
    const parts = [{ text: "2 agents working", failed: false }, { text: "1 done", failed: false }, { text: "1 failed", failed: true }]
    expect(subagentLine(active, child, nested)).toEqual({ mark: "running", goal: "Trace the issue", fact: { kind: "tally", environment: "cloud", parts } })
    expect(subagentLine(active, child, { ...nested, working: 0 })).toEqual(subagentLine(active, child))
    const failed: AgentGroupBlock = { ...base, status: "error", failure: { title: "Failed", message: "Rate limited", guidance: "" } }
    expect(subagentLine(failed, undefined, nested)).toEqual({ mark: "failed", goal: "Trace the issue", fact: { kind: "tally", parts }, quiet: { text: "Rate limited" } })
    expect(subagentLine({ ...base, status: "completed", summary: "Fixed" }, undefined, { ...nested, working: 0 }).fact).toEqual({ kind: "state", text: "Fixed" })
  })

  it("names the persona until the launch states a goal, and live work before the first call", () => {
    const initializing: AgentGroupBlock = { ...base, status: "pending", duration: 0, model: "" }
    expect(subagentLine(initializing, undefined)).toEqual({ mark: "waiting", goal: "Trace the issue", fact: { kind: "state", text: "Initializing..." }, initializing: true })
    expect(subagentLine({ ...initializing, description: INITIALIZING_DESCRIPTION }, undefined).goal).toBe("Explorer")
    expect(subagentLine({ ...base, status: "active", linkUri: "flywheel://session/child", duration: 0, activity: { name: "Read", detail: "earlier.ts" } }, undefined).fact)
      .toEqual({ kind: "activity", tool: "Read", text: "earlier.ts" })
    expect(subagentLine({ ...base, status: "completed", duration: 0 }, undefined).fact).toEqual({ kind: "state", text: "Completed" })
    expect(subagentLine({ ...base, status: "active" }, undefined).fact).toEqual({ kind: "state", text: "Working" })
  })

  it("counts the time of the active run only while the agent works", () => {
    const time = (block: AgentGroupBlock) => subagentHeader(block, "Trace the issue", 8000).find(part => part.kind === "time")?.text
    expect(time({ ...base, status: "active", activeStartedAt: 5000 })).toBe("5s")
    expect(time({ ...base, status: "completed", activeStartedAt: 5000 })).toBe("2s")
    const { duration: _duration, ...untimed } = base
    expect(time({ ...untimed, status: "completed" })).toBeUndefined()
  })

  it.each([
    ["waiting", "Waiting"], ["thinking", "Thinking"], ["generating", "Generating"], ["executing_tools", "Executing"],
    ["idle", "Working"], ["absent", "Working"],
  ] as const)("shows %s before the first call", (activity, text) => {
    const child = childCardStatus({ activity, waitingOnBackgroundWork: false, replyWaits: [] }, "parent")
    expect(subagentLine({ ...base, status: "active", totalToolCount: 0 }, child).fact).toEqual({ kind: "state", text })
  })

  it("shows what the environment of a new agent waits for, and leads a running agent's line with the environment's word", () => {
    const starting: AgentGroupBlock = { ...base, status: "active", duration: 0, linkUri: "flywheel://session/child" }
    const status = { activity: "waiting", waitingOnBackgroundWork: false, replyWaits: [] } as const
    expect(subagentLine(starting, childCardStatus({ ...status, environmentWait: "Starting machine" }, "parent")).fact).toEqual({ kind: "state", text: "Starting machine" })
    const onMachine = childCardStatus({ ...status, environmentLabel: "cloud" }, "parent")
    expect(subagentLine(starting, onMachine).fact).toEqual({ kind: "state", text: "Starting", environment: "cloud" })
    const running = { ...base, status: "active" as const, activity: { name: "Read", detail: "a.ts" } }
    expect(subagentLine(running, onMachine).fact).toEqual({ kind: "activity", tool: "Read", text: "a.ts", environment: "cloud" })
    expect(subagentLine(running, childCardStatus({ ...status, environmentLabel: "cloud", environmentWait: "Connecting again" }, "parent")).fact).toEqual({ kind: "state", text: "Connecting again", environment: "cloud" })
  })

  it.each([["thinking", "Thinking"], ["generating", "Generating"]] as const)("reads %s from the first delta of a response over a finished call and a held environment wait, then the next running call", (activity, text) => {
    const block: AgentGroupBlock = { ...base, status: "active", activity: { name: "Read", detail: "a.ts" } }
    const child = (now: StatusView["activity"], wait?: string) => childCardStatus({ activity: now, waitingOnBackgroundWork: false, replyWaits: [], environmentLabel: "cloud", ...(wait === undefined ? {} : { environmentWait: wait }) }, "parent")
    const streaming = { mark: "running", goal: "Trace the issue", fact: { kind: "state", text, environment: "cloud" } } as const
    expect(subagentLine(block, child("waiting", "Connecting to machine")).fact).toMatchObject({ text: "Connecting to machine" })
    expect(subagentLine(block, child(activity, "Connecting to machine"))).toEqual(streaming)
    expect(subagentLine(block, child(activity))).toEqual(streaming)
    expect(subagentLine({ ...base, status: "active", duration: 0, linkUri: "flywheel://session/child" }, child(activity, "Connecting to machine"))).toEqual(streaming)
    expect(subagentLine({ ...block, activity: { name: "Bash", detail: "bun test" } }, child("executing_tools")).fact).toEqual({ kind: "activity", tool: "Bash", text: "bun test", environment: "cloud" })
  })

  it("offers only the admitted primary control, including a person's Resume", () => {
    const row = { kind: "subagent" as const, admittedActions: ["subagent.interrupt", "subagent.resume"] as const, parentSessionId: "chat" }
    expect(subagentCardControls(row, true)).toEqual({ primary: "interrupt", stop: true })
    expect(subagentCardControls(row, false)).toEqual({ primary: "resume", stop: false })
    expect(subagentCardControls({ ...row, admittedActions: [] }, false)).toEqual({ primary: null, stop: false })
    expect(subagentCardControls(undefined, true)).toEqual({ primary: null, stop: true })
    // An interrupted, partial, or failed child keeps the Cancel its row admits.
    const settled = { kind: "subagent" as const, admittedActions: ["subagent.resume", "background.terminate"] as const, parentSessionId: "chat", parentToolUseId: "call" }
    expect(subagentCardControls(settled, false)).toEqual({ primary: "resume", stop: true })
  })
})
