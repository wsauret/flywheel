import { expect, test } from "bun:test"

import { establishProcessPriority, lowerSessionPriority } from "../../../../../src/infra/process/container/process-priority.js"

/** A process at `nice` that, like any unprivileged one, may only lower itself. */
function unprivileged(nice: number) {
  const process = { nice }
  return {
    process,
    symbols: {
      getpriority: () => process.nice,
      setpriority: (_which: number, _who: number, next: number) => {
        if (next < process.nice) return -1
        process.nice = next
        return 0
      },
    },
  }
}

test.skipIf(process.platform === "win32")("background priority lowers a process, and keeps the value of one that a person already lowered further", () => {
  const outcomes = [0, 10, 15, 20].map((nice) => {
    const api = unprivileged(nice)
    return { established: establishProcessPriority("background", api), nice: api.process.nice }
  })

  // 20 is the lowest priority on macOS, one below the lowest on Linux.
  expect(outcomes).toEqual([{ established: true, nice: 10 }, { established: true, nice: 10 }, { established: true, nice: 15 }, { established: true, nice: 20 }])
})

test("a session's weight is lowered once the kernel's rate limit admits the write, and a kernel without session weights needs none", async () => {
  const refusal = (code: string) => Object.assign(new Error(code), { code })
  const lower = async (...refusals: readonly Error[]) => {
    const pending = [...refusals]
    const steps: string[] = []
    await lowerSessionPriority({
      write: (nice) => {
        steps.push(`write ${nice}`)
        const refused = pending.shift()
        if (refused) throw refused
      },
      sleep: async () => { steps.push("wait") },
    })
    return steps
  }

  expect(await lower(refusal("EAGAIN"), refusal("EAGAIN"))).toEqual(["write 10", "wait", "write 10", "wait", "write 10"])
  expect(await lower(refusal("ENOENT"))).toEqual(["write 10"])
  await expect(lower(refusal("EACCES"))).rejects.toThrow("EACCES")
})
