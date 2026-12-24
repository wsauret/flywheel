import { describe, expect, it } from "bun:test"

import { containerProcessor, posixProcessorPlatform, windowsProcessorPlatform } from "../../../../../src/infra/process/container/container-processor.js"
import type { ContainerProbe } from "../../../../../src/infra/process/container/process-container.js"
import type { DarwinProcessApi } from "../../../../../src/infra/process/kernel/darwin-process-api.js"
import type { WindowsJobApi } from "../../../../../src/infra/process/container/windows-job-object.js"

/** A stat line in the given group, with the clock ticks of processor time
 *  the process used itself, in user and in system mode, and those of the
 *  children it waited for. */
function stat(pid: number, pgid: number, ticks: { readonly user?: number; readonly system?: number; readonly childUser?: number; readonly childSystem?: number } = {}): string {
  // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime ... threads(20) ... starttime(22)
  return `${pid} (job) R 1 ${pgid} ${pgid} 0 0 0 0 0 0 0 ${ticks.user ?? 0} ${ticks.system ?? 0} ${ticks.childUser ?? 0} ${ticks.childSystem ?? 0} 20 0 1 0 100`
}

function procfsProbe(table: Map<number, string>, reads: number[] = []): ContainerProbe {
  return {
    signal: () => undefined,
    groupExists: () => true,
    procfs: {
      listPids: () => [...table.keys()],
      readStat: (pid) => {
        reads.push(pid)
        const text = table.get(pid)
        return text === undefined ? { kind: "absent" } : { kind: "content", text }
      },
      readEnviron: () => ({ kind: "unreadable" }),
      bootId: () => ({ kind: "unreadable" }),
    },
  }
}

describe("container processor", () => {
  it("counts the runnable threads of each group's members, and the processor time they used with that of the members that ended", () => {
    // Member 11 waited for children that used 3 s, and member 30 is in no asked group.
    const table = new Map([
      [10, stat(10, 10, { user: 30, system: 20 })],
      [11, stat(11, 10, { user: 150, system: 50, childUser: 200, childSystem: 100 })],
      [12, stat(12, 10)],
      [20, stat(20, 20, { user: 100, system: 25 })],
      [30, stat(30, 99, { user: 900 })],
    ])
    const runnable = new Map([[10, 0], [11, 4], [12, 1], [20, 2], [30, 8]])
    const reads: number[] = []
    const reader = containerProcessor(posixProcessorPlatform(procfsProbe(table, reads), undefined, (pid) => runnable.get(pid) ?? 0))
    expect(reader.measure([{ pid: 10, token: "a" }, { pid: 20, token: "b" }])).toEqual(new Map([["a", { threads: 5, seconds: 5.5 }], ["b", { threads: 2, seconds: 1.25 }]]))
    // One scan answers every group: each process is read once, however many containers ask.
    expect(reads).toEqual([10, 11, 12, 20, 30])
  })

  it("reads a macOS group with one listing, and one thread count and one processor time for each member", () => {
    const calls: string[] = []
    const unasked = (): never => { throw new Error("not asked by a reading") }
    const libproc: DarwinProcessApi = {
      query: unasked, pids: unasked, children: unasked, executable: unasked, processArguments: unasked, environment: unasked, bootSession: unasked, footprintBytes: unasked,
      group: (pgid) => { calls.push(`group ${pgid}`); return pgid === 10 ? [10, 11] : undefined },
      runnableThreads: (pid) => { calls.push(`threads ${pid}`); return pid === 11 ? 3 : 0 },
      // Member 10 ended since the listing, so the kernel does not answer for it.
      processorSeconds: (pid) => { calls.push(`seconds ${pid}`); return pid === 11 ? 7.5 : undefined },
    }
    const reader = containerProcessor(posixProcessorPlatform({ signal: () => undefined, groupExists: () => true, libproc }))
    // The listing of group 20 did not answer, so that container is absent.
    expect(reader.measure([{ pid: 10, token: "a" }, { pid: 20, token: "b" }])).toEqual(new Map([["a", { threads: 3, seconds: 7.5 }]]))
    expect(calls).toEqual(["group 10", "group 20", "threads 10", "seconds 10", "threads 11", "seconds 11"])
  })

  it("holds every member except the supervisor, including a child started during the hold", () => {
    const table = new Map([[10, stat(10, 10)], [11, stat(11, 10)]])
    const signals: string[] = []
    const reader = containerProcessor(posixProcessorPlatform(procfsProbe(table), (pid, name) => {
      signals.push(`${name} ${pid}`)
      if (pid === 11 && name === "SIGSTOP") table.set(12, stat(12, 10))
      return true
    }))
    expect(reader.hold({ pid: 10, token: "a" })).toBe(true)
    expect(signals).toEqual(["SIGSTOP 11", "SIGSTOP 12"])
    reader.release({ pid: 10, token: "a" })
    expect(signals.at(-1)).toBe("SIGCONT -10")
  })

  it("resumes what it stopped when the members keep changing", () => {
    let next = 11
    const table = new Map([[10, stat(10, 10)], [11, stat(11, 10)]])
    const signals: string[] = []
    const reader = containerProcessor(posixProcessorPlatform(procfsProbe(table), (pid, name) => {
      signals.push(`${name} ${pid}`)
      if (name === "SIGSTOP") table.set(++next, stat(next, 10))
      return true
    }))
    expect(reader.hold({ pid: 10, token: "a" })).toBe(false)
    expect(signals.at(-1)).toBe("SIGCONT -10")
  })

  it("does not hold a container with a member it cannot stop, and continues what it stopped", () => {
    const table = new Map([[10, stat(10, 10)], [11, stat(11, 10)], [12, stat(12, 10)]])
    const signals: string[] = []
    const reader = containerProcessor(posixProcessorPlatform(procfsProbe(table), (pid, name) => {
      signals.push(`${name} ${pid}`)
      return pid !== 12
    }))
    expect(reader.hold({ pid: 10, token: "a" })).toBe(false)
    expect(signals).toEqual(["SIGSTOP 11", "SIGSTOP 12", "SIGCONT -10"])
  })

  it("continues a container it never held, which undoes a hold an earlier reader left", () => {
    const table = new Map([[10, stat(10, 10)], [11, stat(11, 10)]])
    const signals: string[] = []
    const reader = containerProcessor(posixProcessorPlatform(procfsProbe(table), (pid, name) => { signals.push(`${name} ${pid}`); return true }))
    reader.release({ pid: 10, token: "a" })
    expect(signals).toEqual(["SIGCONT -10"])
  })

  it("sums a Windows job's members from one system snapshot, reads the job's processor time, and suspends and resumes each member except the supervisor", () => {
    const calls: string[] = []
    const members = [10, 11, 12]
    const jobs: WindowsJobApi = {
      create: () => undefined,
      open: (name) => {
        calls.push(`open ${name}`)
        return {
          kind: "opened",
          job: {
            admit: () => true, letChildrenLeave: () => true, raisePriority: () => true, terminate: () => undefined, close: () => { calls.push(`close ${name}`) },
            pids: () => members,
            suspend: (pid) => { calls.push(`suspend ${pid}`); return true },
            resume: (pid) => { calls.push(`resume ${pid}`); return true },
            processorSeconds: () => 12.5,
          },
        }
      },
    }
    let snapshots = 0
    const processes = { runnableThreads: () => { snapshots += 1; return new Map([[11, 3], [12, 1], [99, 6]]) } }
    const reader = containerProcessor(windowsProcessorPlatform(jobs, processes))
    const container = { pid: 10, token: "t" }
    expect(reader.measure([container, { pid: 20, token: "u" }])).toEqual(new Map([["t", { threads: 4, seconds: 12.5 }], ["u", { threads: 4, seconds: 12.5 }]]))
    expect(snapshots).toBe(1)
    expect(reader.hold(container)).toBe(true)
    reader.release(container)
    expect(calls.filter((call) => call.startsWith("suspend") || call.startsWith("resume"))).toEqual(["suspend 11", "suspend 12", "resume 11", "resume 12"])
    // Every open is closed again, so no handle here keeps the job alive.
    expect(calls.filter((call) => call.startsWith("close")).length).toBe(calls.filter((call) => call.startsWith("open")).length)
  })
})
