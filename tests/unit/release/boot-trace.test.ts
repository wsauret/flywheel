import { describe, expect, test } from "bun:test"
import { firstFrameMs, newChatReadyMs, parseBootTrace, remoteQuestions, sessionListReadyMs } from "../../release/lib/boot-trace.js"

describe("firstFrameMs", () => {
  test("parses only boot lines and uses the first content frame", () => {
    const phases = parseBootTrace([
      "[boot +150ms] opentui first frame",
      "some stray warning",
      "[boot +340ms] content frame",
      "[boot +5ms] content frame",
      "",
    ].join("\n"))
    expect(phases).toEqual([
      { elapsedMs: 150, label: "opentui first frame" },
      { elapsedMs: 340, label: "content frame" },
      { elapsedMs: 5, label: "content frame" },
    ])
    expect(firstFrameMs(phases)).toEqual({ kind: "ready", elapsedMs: 340 })
  })

  test("the renderer's first frame does not stand in for the content frame", () => {
    expect(firstFrameMs(parseBootTrace("[boot +450ms] opentui first frame"))).toEqual({ kind: "missing", phase: "content frame" })
  })
})

describe("newChatReadyMs", () => {
  const inputReady = "[boot +900ms] chat input mode ready"

  test("a welcome card that lags the prompt decides readiness", () => {
    const phases = parseBootTrace(`${inputReady}\n[boot +30000ms] session intro visible`)
    expect(newChatReadyMs(phases)).toEqual({ kind: "ready", elapsedMs: 30000 })
  })

  test("a prompt that lags the welcome card decides readiness", () => {
    const phases = parseBootTrace(`[boot +700ms] session intro visible\n${inputReady}`)
    expect(newChatReadyMs(phases)).toEqual({ kind: "ready", elapsedMs: 900 })
  })

  test("readiness needs both the welcome card and chat input mode", () => {
    expect(newChatReadyMs(parseBootTrace(inputReady))).toEqual({ kind: "missing", phase: "session intro visible" })
    expect(newChatReadyMs(parseBootTrace("[boot +700ms] session intro visible"))).toEqual({ kind: "missing", phase: "chat input mode ready" })
  })
})

describe("sessionListReadyMs", () => {
  test("reads complete catalog hydration and names the phase when it is absent", () => {
    expect(sessionListReadyMs(parseBootTrace("[boot +3100ms] session list ready"))).toEqual({ kind: "ready", elapsedMs: 3100 })
    expect(sessionListReadyMs([])).toEqual({ kind: "missing", phase: "session list ready" })
  })
})

describe("remoteQuestions", () => {
  test("sums the answer time of every picker question and keeps when the first one showed", () => {
    const phases = parseBootTrace([
      "[boot +400ms] remote project question shown",
      "[boot +2400ms] remote project question answered",
      "[boot +2500ms] remote project question shown",
      "[boot +3000ms] remote project question answered",
      "[boot +3600ms] opentui first frame",
    ].join("\n"))
    expect(remoteQuestions(phases)).toEqual({ kind: "answered", firstShownMs: 400, answerWaitMs: 2500 })
  })

  test("a launch that asked nothing, or left a question open, reads no answer time", () => {
    expect(remoteQuestions(parseBootTrace("[boot +3600ms] opentui first frame"))).toEqual({ kind: "missing", phase: "remote project question shown" })
    expect(remoteQuestions(parseBootTrace("[boot +400ms] remote project question shown"))).toEqual({ kind: "missing", phase: "remote project question answered" })
  })
})
