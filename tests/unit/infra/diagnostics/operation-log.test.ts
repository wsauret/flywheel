import { describe, expect, it, spyOn } from "bun:test"
import { InvariantViolation } from "../../../../src/infra/guards/invariant.js"
import { loggedOperation, recordBackgroundFailure, type OperationLogger } from "../../../../src/infra/diagnostics/operation-log.js"

type LogFields = { [key: string]: unknown } | undefined

interface LogCall {
  readonly level: "debug" | "info" | "warn" | "error"
  readonly message: unknown
  readonly extra: LogFields
}

function recordingLogger() {
  const calls: LogCall[] = []
  return {
    calls,
    log: {
      debug: (message?: string | Error, extra?: LogFields) => { calls.push({ level: "debug", message, extra }) },
      info: (message?: string | Error, extra?: LogFields) => { calls.push({ level: "info", message, extra }) },
      warn: (message?: string | Error, extra?: LogFields) => { calls.push({ level: "warn", message, extra }) },
      error: (message?: string | Error, extra?: LogFields) => { calls.push({ level: "error", message, extra }) },
    } satisfies OperationLogger,
  }
}

describe("operation log", () => {
  it("logs async operation start and summarized completion", async () => {
    const { calls, log } = recordingLogger()

    const result = await loggedOperation(
      { log, operation: "hydrate range", fields: { sessionId: "s1" }, summarize: (value: readonly string[]) => ({ rows: value.length }) },
      async () => ["a", "b"],
    )

    expect(result).toEqual(["a", "b"])
    expect(calls.map((call) => [call.level, call.message])).toEqual([
      ["debug", "hydrate range start"],
      ["info", "hydrate range done"],
    ])
    expect(calls[1]?.extra).toMatchObject({ sessionId: "s1", rows: 2 })
    expect(typeof calls[1]?.extra?.durationMs).toBe("number")
  })

  it("logs failures at error with structured cause detail even below the slow threshold", async () => {
    const { calls, log } = recordingLogger()
    const cause = new Error("inner")
    const failure = new Error("outer", { cause })

    await expect(loggedOperation({ log, operation: "read rows", slowMs: 60_000, fields: { aggregateId: "a1" } }, async () => {
      throw failure
    })).rejects.toBe(failure)

    expect(calls.map((call) => [call.level, call.message])).toEqual([
      ["debug", "read rows start"],
      ["error", "read rows failed"],
    ])
    // The rendered message carries the cause; the detail keeps it structured too.
    expect(calls[1]?.extra).toMatchObject({
      aggregateId: "a1",
      error: "outer: inner",
      errorDetail: { kind: "error", message: "outer: inner", cause: { kind: "error", message: "inner" } },
    })
  })

  it("records an aborted operation as interrupted at its completion level, not as a failure", async () => {
    const { calls, log } = recordingLogger()
    const abort = new DOMException("Owner closed", "AbortError")

    await expect(loggedOperation({ log, operation: "send turn", fields: { sessions: 2 } }, async () => {
      throw abort
    })).rejects.toBe(abort)
    await expect(loggedOperation({ log, operation: "read summary", level: "debug" }, async () => {
      throw abort
    })).rejects.toBe(abort)

    expect(calls.map((call) => [call.level, call.message])).toEqual([
      ["debug", "send turn start"],
      ["info", "send turn interrupted"],
      ["debug", "read summary start"],
      ["debug", "read summary interrupted"],
    ])
    expect(calls[1]?.extra).toMatchObject({ sessions: 2, error: "Owner closed" })
  })

  it("records a failure at the failure level its caller states", async () => {
    const { calls, log } = recordingLogger()

    await expect(loggedOperation({ log, operation: "read summary", failureLevel: "warn" }, async () => {
      throw new Error("index unavailable")
    })).rejects.toThrow("index unavailable")

    expect(calls.map((call) => [call.level, call.message])).toEqual([
      ["debug", "read summary start"],
      ["warn", "read summary failed"],
    ])
    expect(calls[1]?.extra).toMatchObject({ error: "index unavailable", errorDetail: { kind: "error", message: "index unavailable" } })
  })

  it("records a background failure at WARN, an invariant violation at ERROR, and an abort at DEBUG", () => {
    const { calls, log } = recordingLogger()
    const violation = new InvariantViolation({ kind: "schema-mismatch", eventType: "session.duration.recorded", eventPosition: 7, aggregateId: "session:s1", detail: "payload does not parse" })

    recordBackgroundFailure(log, "record session duration", { sessionId: "s1" }, new Error("generation closed"))
    recordBackgroundFailure(log, "record session duration", { sessionId: "s1" }, violation)
    recordBackgroundFailure(log, "record session duration", { sessionId: "s1" }, new DOMException("Owner closed", "AbortError"))

    expect(calls.map((call) => [call.level, call.message])).toEqual([
      ["warn", "record session duration failed"],
      ["error", "record session duration failed"],
      ["debug", "record session duration interrupted"],
    ])
    expect(calls[0]?.extra).toMatchObject({ sessionId: "s1", error: "generation closed", errorDetail: { kind: "error", message: "generation closed" } })
  })

  it("puts the completion record at debug for a hot-path operation", async () => {
    const { calls, log } = recordingLogger()

    await loggedOperation({ log, operation: "list catalog", level: "debug" }, async () => 7)

    expect(calls.map((call) => [call.level, call.message])).toEqual([
      ["debug", "list catalog start"],
      ["debug", "list catalog done"],
    ])
  })

  it("records a completion below its slow threshold at debug and at the threshold at info", async () => {
    const { calls, log } = recordingLogger()
    let now = 0
    const clock = spyOn(performance, "now").mockImplementation(() => now)
    try {
      const options = { log, operation: "flush", slowMs: 10, fields: { tool: "bash" } }
      await loggedOperation(options, async () => { now += 9 })
      await loggedOperation(options, async () => { now += 10 })
    } finally {
      clock.mockRestore()
    }

    expect(calls.map((call) => [call.level, call.message])).toEqual([
      ["debug", "flush start"],
      ["debug", "flush done"],
      ["debug", "flush start"],
      ["info", "flush done"],
    ])
    expect(calls[1]?.extra).toEqual({ tool: "bash", durationMs: 9 })
    expect(calls[3]?.extra).toEqual({ tool: "bash", durationMs: 10, slowMs: 10 })
  })
})
