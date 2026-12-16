import { expect, test } from "bun:test"
import { readRetainedQuery } from "../../../../../src/protocol/client/modules/retained-query.js"

const unavailable = async (): Promise<number> => { throw new Error("Read failed") }

test("a failed refresh preserves the last value only within its scope and a successful read clears the error", async () => {
  expect(await readRetainedQuery("session-a", unavailable)).toEqual({ key: "session-a", value: undefined, error: "Read failed" })
  const first = await readRetainedQuery("session-a", async () => 42)
  const failed = await readRetainedQuery("session-a", unavailable, first)
  expect(failed).toEqual({ key: "session-a", value: 42, error: "Read failed" })
  const refreshed = await readRetainedQuery("session-a", async () => 43, failed)
  expect(refreshed).toEqual({ key: "session-a", value: 43, error: undefined })
  expect(await readRetainedQuery("session-b", unavailable, refreshed)).toEqual({ key: "session-b", value: undefined, error: "Read failed" })
})
