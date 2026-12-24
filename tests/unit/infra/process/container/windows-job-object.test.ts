import { toArrayBuffer, type Pointer } from "bun:ffi"
import { describe, expect, test } from "bun:test"

import { createWindowsJobApi } from "../../../../../src/infra/process/container/windows-job-object.js"

const ERROR_FILE_NOT_FOUND = 2
const ERROR_ACCESS_DENIED = 5
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1

/** The kernel32 calls an open and an accounting query make, scripted. The
 *  real library is only present on Windows, and what needs proving here is
 *  the mapping from return values, error codes, and written bytes to
 *  answers, which is platform-independent. `accounting` writes the
 *  `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION` that the query answers; without
 *  it the query fails, as a query for any other information does. */
function fakeKernel32(script: { readonly handle?: number; readonly lastError?: number; readonly accounting?: (information: DataView) => void }) {
  const closed: number[] = []
  const queries: number[] = []
  const symbols = {
    OpenJobObjectW: () => script.handle ?? 0,
    GetLastError: () => script.lastError ?? 0,
    CloseHandle: (handle: number) => { closed.push(handle); return 1 },
    QueryInformationJobObject: (_handle: number, information: number, buffer: Pointer, size: number) => {
      queries.push(information)
      if (information !== JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION || script.accounting === undefined) return 0
      script.accounting(new DataView(toArrayBuffer(buffer, 0, size)))
      return 1
    },
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: a dlopen result's type brands each symbol and returned pointer with private tags that only dlopen produces, so a scripted stand-in cannot carry it
  return { api: createWindowsJobApi({ symbols } as never, { symbols: {} } as never), closed, queries }
}

describe("windows job open", () => {
  test("holds the container it opened until the handle is closed", () => {
    const { api, closed } = fakeKernel32({ handle: 7 })

    const opened = api.open("Local\\flywheel-owned-test")

    expect(opened.kind).toBe("opened")
    if (opened.kind === "opened") opened.job.close()
    expect(closed).toEqual([7])
  })

  test("reads only the error that means no such name as a container nobody created", () => {
    expect(fakeKernel32({ lastError: ERROR_FILE_NOT_FOUND }).api.open("Local\\flywheel-owned-test")).toEqual({ kind: "not-found" })
  })

  test("proves nothing when the open fails for any other reason", () => {
    // A container that refuses this side, or an open that failed for a
    // reason of its own, may still hold processes. Reading it as never
    // created would release a lease over them.
    expect(fakeKernel32({ lastError: ERROR_ACCESS_DENIED }).api.open("Local\\flywheel-owned-test")).toEqual({ kind: "unavailable", code: ERROR_ACCESS_DENIED })
  })
})
describe("windows job processor time", () => {
  /** The job a scripted open answers. */
  function openedJob(script: Parameters<typeof fakeKernel32>[0]) {
    const kernel = fakeKernel32({ handle: 7, ...script })
    const opened = kernel.api.open("Local\\flywheel-owned-test")
    if (opened.kind !== "opened") throw new Error("the scripted open did not answer a job")
    return { job: opened.job, queries: kernel.queries }
  }

  test("states the user and the kernel time of the job, which count 100 ns each, in seconds", () => {
    const { job } = openedJob({
      accounting(information) {
        // TotalUserTime and TotalKernelTime, then the two times of the
        // current period, which are not the job's whole time.
        information.setBigInt64(0, 12_500_000n, true)
        information.setBigInt64(8, 7_500_000n, true)
        information.setBigInt64(16, 990_000_000n, true)
        information.setBigInt64(24, 880_000_000n, true)
      },
    })

    expect(job.processorSeconds()).toBe(2)
  })

  test("proves nothing when the accounting query fails", () => {
    expect(openedJob({}).job.processorSeconds()).toBeUndefined()
  })

  test("asks nothing of a handle it has closed", () => {
    const { job, queries } = openedJob({ accounting: (information) => { information.setBigInt64(0, 12_500_000n, true) } })
    job.close()

    expect(job.processorSeconds()).toBeUndefined()
    expect(queries).toEqual([])
  })
})