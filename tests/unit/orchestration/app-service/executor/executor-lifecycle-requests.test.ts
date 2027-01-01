import { describe, expect, test } from "bun:test"
import { createExecutorLifecycleRequests } from "../../../../../src/orchestration/app-service/executor/executor-lifecycle-requests.js"
import { decodeProjectExecutorEvent, type ProjectExecutorCommand } from "../../../../../src/orchestration/app-service/executor/project-executor-protocol.js"

const never = new Promise<never>(() => {})

describe("account lifecycle requests of one executor generation", () => {
  test("a lost transport fails a continuation in flight, and a late reply cannot settle its retry", async () => {
    const requests = createExecutorLifecycleRequests(undefined)
    const sent: unknown[] = []
    const send = async (message: ProjectExecutorCommand) => { sent.push(message) }
    const continuation = requests.continueSavedWork(send, never)
    expect(sent).toEqual([{ kind: "continue_saved_work", id: 1 }])

    requests.detached(new Error("socket closed"))
    await expect(continuation).rejects.toThrow("socket closed")
    const again = requests.continueSavedWork(send, never)
    expect(sent.at(-1)).toEqual({ kind: "continue_saved_work", id: 2 })
    requests.hear({ kind: "saved_work_continued", id: 1, pending: 0, at: null, next: null }, send)
    requests.hear({ kind: "saved_work_continued", id: 2, pending: 1, at: 1_000, next: 2_000 }, send)
    expect(await again).toEqual({ pending: 1, at: 1_000, next: 2_000 })
  })

  test("a capacity wake is answered once the account recorded it, and with the refusal when it could not", async () => {
    const recorded: unknown[] = []
    const requests = createExecutorLifecycleRequests(async (at, source) => {
      if (at === 2_000) throw new Error("account store busy")
      recorded.push([at, source])
    })
    const answers: unknown[] = []
    const send = async (message: ProjectExecutorCommand) => { answers.push(message) }
    const frame = decodeProjectExecutorEvent({ kind: "capacity_wake", id: 1, at: 1_000, source: "probe" })
    if (!frame) throw new Error("The module deadline did not decode")
    requests.hear(frame, send)
    requests.hear({ kind: "capacity_wake", id: 2, at: 2_000 }, send)
    await Bun.sleep(0)
    expect(recorded).toEqual([[1_000, "probe"]])
    expect(answers).toEqual([
      { kind: "capacity_wake_recorded", id: 1 },
      { kind: "capacity_wake_recorded", id: 2, error: "account store busy" },
    ])
  })
})
