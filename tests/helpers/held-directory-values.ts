import { spyOn } from "bun:test"
import * as fs from "node:fs"

/** Whether a confirmed directory watch holds derived values on this platform.
 *  Windows computes every read until a native run proves its watch, so a case
 *  there asserts that every request reads and that nothing is held. */
export const HOLDS_DIRECTORY_VALUES = process.platform !== "win32"

/** Captures the periodic callbacks that watches schedule, so a case runs each revalidation itself. */
export function capturedIntervals() {
  const revalidations: Array<Parameters<typeof setInterval>[0]> = []
  // A real handle, already cleared, stands in for each captured interval, so a watch still unrefs and clears it.
  const inert = setInterval(() => {}, 1_000_000)
  clearInterval(inert)
  const spy = spyOn(globalThis, "setInterval").mockImplementation(new Proxy(globalThis.setInterval, {
    apply(_target, _receiver, [revalidation]: Parameters<typeof setInterval>) {
      revalidations.push(revalidation)
      return inert
    },
  }))
  return {
    /** Runs each captured revalidation once and resolves when all of them have finished. */
    revalidate: async (): Promise<void> => { await Promise.all(revalidations.map((revalidation) => typeof revalidation === "function" ? revalidation() : undefined)) },
    restore: () => { spy.mockRestore() },
  }
}

/** The `node:fs` calls that examine or read an entry on the calling thread. */
const SYNCHRONOUS_FILE_CALLS = ["lstatSync", "statSync", "fstatSync", "existsSync", "accessSync", "readdirSync", "readlinkSync", "openSync", "readSync", "readFileSync"] as const

/** Counts the synchronous `node:fs` examinations and reads that this thread makes until `restore`. */
export function synchronousFileCalls() {
  const spies = SYNCHRONOUS_FILE_CALLS.map((name) => spyOn(fs, name))
  return {
    count: () => spies.reduce((total, spy) => total + spy.mock.calls.length, 0),
    restore: () => { for (const spy of spies) spy.mockRestore() },
  }
}