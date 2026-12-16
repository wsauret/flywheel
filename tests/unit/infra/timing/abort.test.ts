import { describe, expect, test } from "bun:test"

import { awaitWithAbortSignal, isAbortError } from "../../../../src/infra/timing/abort.js"

describe("isAbortError", () => {
  test("recognizes AbortError from both DOM and ordinary errors", () => {
    expect(isAbortError(new DOMException("Aborted", "AbortError"))).toBe(true)
    const err = new Error("aborted")
    err.name = "AbortError"
    expect(isAbortError(err)).toBe(true)
  })

  test("requires the AbortError name on an actual error", () => {
    expect(isAbortError(new Error("boom"))).toBe(false)
    expect(isAbortError(new DOMException("nope", "TimeoutError"))).toBe(false)
    expect(isAbortError({ name: "AbortError" })).toBe(false)
    expect(isAbortError(null)).toBe(false)
  })
})

describe("awaitWithAbortSignal", () => {
  test("rejects with the reason of a signal that aborted before the call and still observes the abandoned operation", async () => {
    const controller = new AbortController()
    const reason = new DOMException("The caller left", "AbortError")
    controller.abort(reason)
    const operation = Promise.withResolvers<string>()
    const unhandled: unknown[] = []
    const record = (error: unknown) => { unhandled.push(error) }
    process.on("unhandledRejection", record)
    try {
      const waited = awaitWithAbortSignal(operation.promise, controller.signal)
      operation.reject(new Error("Query closed before response received"))

      expect(await waited.then(() => undefined, (error: unknown) => error)).toBe(reason)
      await Bun.sleep(0)
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", record)
    }
  })
})
