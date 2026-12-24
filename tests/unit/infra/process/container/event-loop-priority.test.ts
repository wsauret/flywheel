import { expect, test } from "bun:test"

import type { DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { prioritizeEventLoop } from "../../../../../src/infra/process/container/event-loop-priority.js"

const USER_INITIATED = 0x19

/** Reads the class of a thread of its own before and after the call, so the
 *  class of the test's thread never changes. */
const READER = `
import { dlopen } from "bun:ffi"
import { prioritizeEventLoop } from ${JSON.stringify(new URL("../../../../../src/infra/process/container/event-loop-priority.ts", import.meta.url).href)}
const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { qos_class_self: { args: [], returns: "u32" } })
const before = symbols.qos_class_self()
prioritizeEventLoop()
postMessage([before, symbols.qos_class_self()])
`

test.skipIf(process.platform !== "darwin")("the calling thread takes the user-initiated class on macOS", async () => {
  const url = URL.createObjectURL(new Blob([READER], { type: "application/typescript" }))
  const worker = new Worker(url)
  try {
    const [before, after] = await new Promise<readonly number[]>((resolve, reject) => {
      worker.addEventListener("message", (event) => { resolve(event.data) }, { once: true })
      worker.addEventListener("error", (event) => { reject(new Error(event.message)) }, { once: true })
    })
    expect(before).not.toBe(USER_INITIATED)
    expect(after).toBe(USER_INITIATED)
  } finally {
    worker.terminate()
    URL.revokeObjectURL(url)
  }
})

test("a class that cannot be set is recorded once and never stops the start", async () => {
  const records: DebugLogRecordInput[] = []
  await Log.init({ forward: (record) => { records.push(record) } })
  try {
    prioritizeEventLoop(() => { throw new Error("refused") })
    // The record is written through a lazy import of the log.
    await Bun.sleep(1)
    expect(records).toEqual([{
      type: "log.warn",
      payload: { service: "event-loop-priority", message: "this event loop could not be scheduled ahead of tool commands", error: "refused" },
    }])
  } finally {
    await Log.closeGlobal()
  }
})
