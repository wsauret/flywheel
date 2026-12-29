import { expect, test } from "bun:test"
import { rowMark, showsUnread } from "../../../../../src/protocol/client/session/row-marks.js"

test("a session shows only its most important mark, with unread messages beside the time", () => {
  const pinned = { question: false, stopped: undefined, error: false, working: false, pinned: true }
  const working = { ...pinned, working: true }
  const error = { ...working, error: true }
  const finished = { ...pinned, error: true, stopped: { ending: { kind: "completed" } } } as const
  const marks = [
    rowMark({ ...finished, question: true }),
    rowMark(finished),
    rowMark({ ...pinned, stopped: { ending: { kind: "refused" } } }),
    rowMark(error),
    rowMark(working),
    rowMark(pinned),
    rowMark({ ...pinned, pinned: false }),
  ]
  expect(marks).toEqual(["question", "stopped", "failed", "failed", "working", "pinned", undefined])
  expect(showsUnread(true, rowMark(working))).toBe(true)
  expect(showsUnread(true, rowMark(error))).toBe(true)
  expect(showsUnread(false, rowMark(working))).toBe(false)
  expect(showsUnread(true, rowMark({ ...working, question: true }))).toBe(false)
})
