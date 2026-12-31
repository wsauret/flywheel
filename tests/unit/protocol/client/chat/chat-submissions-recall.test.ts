import { describe, expect, it } from "bun:test"
import type { ChatInputLike } from "../../../../../src/infra/substrate/events/chat-input.js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createChatSubmissions, shownQueuedRows, type ChatSubmissionsDeps } from "../../../../../src/protocol/client/chat/chat-submissions.js"

const WAITING_RECALL = "Flywheel is still sending this message, so you cannot edit it now. If the connection is down, Flywheel sends it when the connection returns."
const TAKEN_RECALL = "The agent already has this message, so it cannot be recalled."

type TranscriptReading = NonNullable<ReturnType<NonNullable<ChatSubmissionsDeps["transcript"]>>>

/** A resident window that reaches the session's first block, so it proves
 *  nothing about the messages it does not hold. */
const WHOLE = { startBlockIndex: 0 }

/** The owner with no lane that ever opens. */
function submissionsOf(deps: Omit<ChatSubmissionsDeps, "lanes">) {
  return createChatSubmissions({ lanes: { onLane: () => () => {} }, ...deps })
}

/** A message row as the runtime shows it, queued unless `over` says otherwise. */
function messageRow(id: string, over: Partial<Extract<FrontendOutputBlock, { kind: "userMessage" }>> = {}) {
  return { kind: "userMessage" as const, id: `row:${id}`, content: id, timestamp: 0, pending: true, injected: false, submissionIds: [id], ...over }
}

/** The owner over session `s`, whose transcript, clock, and runtime recall the test drives. */
function recallHarness() {
  let transcript: TranscriptReading = { blocks: [], hasNewer: false }
  let clock = 0
  let asked = 0
  const submissions = submissionsOf({ dispatch: async () => ({ ok: true }), now: () => clock, transcript: () => transcript })
  return {
    submissions,
    asked: () => asked,
    at(ms: number) { clock = ms },
    show(blocks: readonly FrontendOutputBlock[], hasNewer = false) {
      transcript = { blocks, hasNewer }
      submissions.observe("s", blocks, WHOLE, "deltas")
    },
    up: (answer: ChatInputLike | null | Promise<ChatInputLike | null> = null) => submissions.recallQueued("s", async () => { asked += 1; return answer }),
    /** The queued rows a client still shows. */
    rows: () => shownQueuedRows(transcript.blocks.flatMap((block) => block.kind === "userMessage" && block.pending ? [block] : []), submissions.recalled()).map((row) => row.content),
  }
}

describe("a recall is all or nothing (PI-INTERACTION-227)", () => {
  it("hides the recalled row with the reply, before the runtime's transcript drops it, and forgets it once it left", async () => {
    const recall = recallHarness()
    recall.show([messageRow("first"), messageRow("second")])
    const changes = new Set<string>()
    recall.submissions.subscribe((sessionId) => { changes.add(sessionId) })
    expect(await recall.up({ text: "second", submissionIds: ["second"] })).toEqual({ kind: "input", input: { text: "second", submissionIds: ["second"] } })
    expect(changes).toEqual(new Set(["s"]))
    expect(recall.rows()).toEqual(["first"])
    recall.show([messageRow("first"), messageRow("second")])
    expect(recall.rows()).toEqual(["first"])
    recall.show([messageRow("first")])
    await recall.up({ text: "first", submissionIds: ["first"] })
    expect([...recall.submissions.recalled()]).toEqual(["first"])
  })

  it("keeps a recalled message hidden when its queued row arrives after the reply", async () => {
    const recall = recallHarness()
    await recall.submissions.send("s", { text: "words" })
    const id = recall.submissions.pending("s")[0]!.id
    await recall.up({ text: "words", submissionIds: [id] })
    expect(recall.submissions.pending("s")).toEqual([])
    recall.show([messageRow(id)])
    expect(recall.rows()).toEqual([])
    // Its hidden row is not a queued message, so Up opens history.
    expect(recall.up()).toEqual({ kind: "history" })
  })

  it("says that the agent has a shown queued message the runtime no longer holds, and opens history on the next Up once the row is read", async () => {
    const recall = recallHarness()
    recall.show([messageRow("first")])
    expect(await recall.up(null)).toEqual({ kind: "kept", notice: TAKEN_RECALL })
    expect(recall.rows()).toEqual(["first"])
    recall.show([messageRow("first", { pending: false })])
    expect(recall.up()).toEqual({ kind: "history" })
    expect(recall.asked()).toBe(1)
  })

  it("says once that the agent has a message sent before its new chat existed", async () => {
    const recall = recallHarness()
    await recall.submissions.send("new", { text: "words" })
    const id = recall.submissions.pending("new")[0]!.id
    recall.submissions.move("new", "s")
    recall.show([messageRow(id)])
    expect(await recall.up(null)).toEqual({ kind: "kept", notice: TAKEN_RECALL })
    recall.show([messageRow(id, { pending: false })])
    expect(recall.up()).toEqual({ kind: "history" })
  })

  it("asks about a sent message whose row has not arrived, which the client shows as queued", async () => {
    const recall = recallHarness()
    await recall.submissions.send("s", { text: "words" })
    expect(await recall.up(null)).toEqual({ kind: "kept", notice: TAKEN_RECALL })
    expect(recall.submissions.pending("s")).toHaveLength(1)
  })

  it("never says that the agent has a message still on its way", async () => {
    const submissions = submissionsOf({ dispatch: () => new Promise(() => {}), transcript: () => ({ blocks: [], hasNewer: false }) })
    void submissions.send("s", { text: "words" })
    expect(await submissions.recallQueued("s", async () => null)).toEqual({ kind: "kept", notice: WAITING_RECALL })
  })

  it("keeps the row of a recall that fails, and the next Up asks again", async () => {
    const recall = recallHarness()
    recall.show([messageRow("first")])
    await expect(recall.up(Promise.reject(new Error("Disconnected")))).rejects.toThrow("Disconnected")
    expect(recall.rows()).toEqual(["first"])
    expect(await recall.up({ text: "first", submissionIds: ["first"] })).toMatchObject({ kind: "input" })
  })

  it.each([
    ["just under two seconds ago", 1_999, { kind: "kept", notice: TAKEN_RECALL }],
    ["two seconds ago", 2_000, { kind: "history" }],
  ] as const)("answers the first Up without the runtime when the agent read the message %s, and the next one with history", (_, elapsed, first) => {
    const recall = recallHarness()
    recall.show([messageRow("first")])
    recall.at(500)
    recall.show([messageRow("first", { pending: false })])
    // A later delivery of the same row is not another reading.
    recall.at(500 + elapsed)
    recall.show([messageRow("first", { pending: false })])
    expect(recall.up()).toEqual(first)
    expect(recall.up()).toEqual({ kind: "history" })
    expect(recall.asked()).toBe(0)
  })

  it("recalls the message that still waits when the agent just read an earlier one", async () => {
    const recall = recallHarness()
    recall.show([messageRow("first"), messageRow("second")])
    recall.show([messageRow("first", { pending: false }), messageRow("second")])
    expect(await recall.up({ text: "second", submissionIds: ["second"] })).toMatchObject({ kind: "input" })
  })

  it("opens history at once, with no runtime call, when only another session's message is queued", () => {
    const recall = recallHarness()
    const from = { sessionId: "parent", name: "Root", relation: "parent" as const }
    recall.show([messageRow("parent", { from })])
    expect(recall.up()).toEqual({ kind: "history" })
    recall.show([messageRow("parent", { from, pending: false })])
    expect(recall.up()).toEqual({ kind: "history" })
    expect(recall.asked()).toBe(0)
  })

  it("asks the runtime while the window is away from the live end, where only an empty answer opens history", async () => {
    const recall = recallHarness()
    recall.show([], true)
    expect(await recall.up(null)).toEqual({ kind: "history" })
    expect(await recall.up({ text: "unseen", submissionIds: ["unseen"] })).toMatchObject({ kind: "input" })
    expect(recall.asked()).toBe(2)
  })

  it("does nothing on a repeated Up while a recall runs", async () => {
    const recall = recallHarness()
    recall.show([messageRow("first"), messageRow("second")])
    const running = recall.up({ text: "second", submissionIds: ["second"] })
    expect(recall.up()).toEqual({ kind: "kept" })
    expect(await running).toMatchObject({ kind: "input" })
    expect(recall.asked()).toBe(1)
  })
})
