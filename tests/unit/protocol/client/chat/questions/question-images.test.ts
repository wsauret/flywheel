import { describe, expect, it } from "bun:test"
import { questionImageReads, scopedQuestionImageReads, type QuestionImageAddress } from "../../../../../../src/protocol/client/chat/questions/question-images.js"
import type { ReadTimers } from "../../../../../../src/protocol/client/runtime/background-reads.js"
import { RuntimeLaneLost } from "../../../../../../src/protocol/client/runtime/connection-failures.js"
import type { QuestionImageResult } from "../../../../../../src/protocol/session/question-protocol-types.js"

const settled = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })
const image: QuestionImageResult = { kind: "image", mediaType: "image/png", data: "AAAA" }
const address: QuestionImageAddress = { sessionId: "s1", toolUseId: "tool-1", question: 0, choiceId: "choice-1" }

/** A runtime whose image query answers from `answers` in order, with lanes
 *  the test opens, and a retry clock whose timers fire only when the test
 *  runs them. */
function runtime(answers: (() => Promise<QuestionImageResult>)[], signal?: AbortSignal) {
  let calls = 0
  const lanes = new Set<(lane: number) => void>()
  let lane = 1
  const query = async () => {
    const answer = answers[calls++]
    if (!answer) throw new Error("unexpected image query")
    return answer()
  }
  const due = new Map<ReturnType<typeof setTimeout>, () => void>()
  const timers: ReadTimers = {
    setTimeout(fire) {
      const handle = setTimeout(() => {}, 0)
      clearTimeout(handle)
      due.set(handle, fire)
      return handle
    },
    clearTimeout(handle) { due.delete(handle) },
  }
  const client = {
    query,
    onLane(listener: (lane: number) => void) {
      lanes.add(listener)
      listener(lane)
      return () => { lanes.delete(listener) }
    },
  }
  return {
    reads: signal ? scopedQuestionImageReads(client, signal, timers) : questionImageReads(client, timers),
    get listeners() { return lanes.size },
    get calls() { return calls },
    openLane() { lane++; for (const listener of lanes) listener(lane) },
    runTimers() { const fire = [...due.values()]; due.clear(); for (const run of fire) run() },
  }
}

describe("questionImageReads", () => {
  it("leaving a temporary form releases retries in backoff and reads waiting for a new lane", async () => {
    for (const failure of [new Error("read failed"), new RuntimeLaneLost(new Error("closed"))]) {
      const form = new AbortController()
      const remote = runtime([async () => { throw failure }, async () => image], form.signal)
      const pending = remote.reads.read(address)
      await settled()
      form.abort()
      remote.runTimers()
      remote.openLane()
      expect(await pending).toEqual({ kind: "missing" })
      expect(remote.calls).toBe(1)
      expect(remote.listeners).toBe(0)
    }
  })

  it("shares one query per image and keeps its result for a preview that mounts again", async () => {
    const remote = runtime([async () => image])
    expect(remote.reads.held(address)).toBeUndefined()
    const [first, second] = await Promise.all([remote.reads.read(address), remote.reads.read(address)])
    expect(first).toEqual(image)
    expect(second).toEqual(image)
    expect(remote.reads.held(address)).toEqual(image)
    expect(await remote.reads.read(address)).toEqual(image)
    expect(remote.calls).toBe(1)
  })

  it("reads again after a failed read backs off, and on the next lane after a read lost with its lane", async () => {
    const remote = runtime([
      async () => { throw new Error("executor restarted") },
      async () => { throw new RuntimeLaneLost(new Error("socket closed")) },
      async () => ({ kind: "missing" }),
    ])
    const read = remote.reads.read(address)
    await settled()
    expect(remote.calls).toBe(1)
    remote.runTimers()
    await settled()
    expect(remote.calls).toBe(2)
    remote.runTimers()
    await settled()
    expect(remote.calls).toBe(2)
    remote.openLane()
    expect(await read).toEqual({ kind: "missing" })
    expect(remote.calls).toBe(3)
  })
})
