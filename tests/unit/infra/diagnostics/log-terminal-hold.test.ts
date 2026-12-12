import { describe, expect, it } from "bun:test"

import type { DebugLogRecordInput } from "../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"

/** Every stderr write while `run` runs, with stderr a terminal or not. */
function stderrWrites(isTTY: boolean, run: () => void): string {
  const chunks: string[] = []
  const originalWrite = process.stderr.write
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY")
  const captureWrite: typeof process.stderr.write = (chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  }
  process.stderr.write = captureWrite
  Object.defineProperty(process.stderr, "isTTY", { value: isTTY, configurable: true })
  try {
    run()
  } finally {
    process.stderr.write = originalWrite
    Object.defineProperty(process.stderr, "isTTY", originalIsTTY ?? { value: undefined, configurable: true })
  }
  return chunks.join("")
}

describe("a diagnostic line while the full-screen TUI holds the terminal", () => {
  it("never reaches a terminal stderr, and reaches it again once the TUI lets the terminal go", () => {
    const release = Log.holdTerminal()
    try {
      expect(stderrWrites(true, () => Log.writeDiagnosticStderr("[boot +5ms] held\n"))).toBe("")
    } finally {
      release()
    }
    expect(stderrWrites(true, () => Log.writeDiagnosticStderr("[boot +9ms] released\n"))).toBe("[boot +9ms] released\n")
  })

  it("still reaches a stderr redirected to a file or a pipe", () => {
    const release = Log.holdTerminal()
    try {
      expect(stderrWrites(false, () => Log.writeDiagnosticStderr("[boot +5ms] held\n"))).toBe("[boot +5ms] held\n")
    } finally {
      release()
    }
  })
})

/** Run `run` with stderr a terminal or not and every stderr write and Log
 *  record captured, and restore stderr and the log sink after it. */
async function captured(isTTY: boolean, run: () => Promise<void>): Promise<{ stderr: string; records: DebugLogRecordInput[] }> {
  const records: DebugLogRecordInput[] = []
  const chunks: string[] = []
  const originalWrite = process.stderr.write
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY")
  const captureWrite: typeof process.stderr.write = (chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  }
  await Log.init({ forward: (record) => { records.push(record) } })
  process.stderr.write = captureWrite
  Object.defineProperty(process.stderr, "isTTY", { value: isTTY, configurable: true })
  try {
    await run()
  } finally {
    process.stderr.write = originalWrite
    Object.defineProperty(process.stderr, "isTTY", originalIsTTY ?? { value: undefined, configurable: true })
    await Log.closeGlobal()
  }
  return { stderr: chunks.join(""), records }
}

/** A process warning is delivered on a later tick. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe("a runtime warning while the full-screen TUI holds a terminal stderr", () => {
  it("becomes one log record with no content instead of a stderr line, repeats are counted, and release restores the runtime's listeners", async () => {
    const before = process.listeners("warning")
    const { stderr, records } = await captured(true, async () => {
      const release = Log.holdTerminal()
      try {
        process.emitWarning("11 resize listeners added to [CliRenderer2]", { type: "MaxListenersExceededWarning", code: "W1" })
        process.emitWarning("11 resize listeners added to [CliRenderer2]", { type: "MaxListenersExceededWarning", code: "W1" })
        await settle()
      } finally {
        release()
      }
    })
    expect(stderr).toBe("")
    expect(records).toEqual([
      { type: "log.warn", payload: { service: "runtime-warning", message: "the runtime raised a warning", name: "MaxListenersExceededWarning", code: "W1" } },
      { type: "log.warn", payload: { service: "runtime-warning", message: "the runtime raised the warning again", name: "MaxListenersExceededWarning", code: "W1", count: 1, windowMs: expect.any(Number) } },
    ])
    expect(process.listeners("warning")).toEqual(before)
  })

  it("leaves the runtime's listeners in place for a stderr redirected to a file or a pipe", async () => {
    const before = process.listeners("warning")
    await captured(false, async () => {
      const release = Log.holdTerminal()
      try {
        expect(process.listeners("warning")).toEqual(before)
      } finally {
        release()
      }
    })
    expect(process.listeners("warning")).toEqual(before)
  })
})
