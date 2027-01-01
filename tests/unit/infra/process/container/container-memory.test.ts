import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"

import { measureCommandMemory } from "../../../../../src/infra/process/container/container-memory.js"
import { CONTAINER_MARK_VARIABLE } from "../../../../../src/infra/process/container/container-mark.js"
import { linuxProcfs } from "../../../../../src/infra/process/kernel/linux-procfs.js"

import { fakePid } from "../../../../helpers/fake-pid.js"

test.skipIf(process.platform !== "linux")("one scan charges each member once across claims and checks available memory, not unused pages", () => {
  const sizes = new Map([10, 11, 12, 20, 30, 31, 99].map(size => [fakePid(size), size]))
  using list = spyOn(linuxProcfs, "listPids").mockReturnValue([...sizes.keys()])
  using stat = spyOn(linuxProcfs, "readStat").mockImplementation((pid) => ({
    kind: "content", text: `${pid} (job) R ${pid === fakePid(31) ? fakePid(30) : 1} ${pid < fakePid(20) ? fakePid(10) : pid} 1 0 0 0 0 0 0 0 0 0 0 0 20 0 1 0 ${pid === fakePid(99) ? 1 : 100}`,
  }))
  using environment = spyOn(linuxProcfs, "readEnviron").mockImplementation((pid) =>
    pid === fakePid(30) ? { kind: "content", text: `${CONTAINER_MARK_VARIABLE}=a\0` } : { kind: "unreadable" })
  const reads: number[] = []
  let available = 501
  const original = fs.readFileSync
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: readFileSync overloads return a Buffer or a string depending on options
  using _files = spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: BufferEncoding | null) => {
    if (path === "/proc/meminfo") return `MemTotal: 10000 kB\nMemFree: 10 kB\nMemAvailable: ${available} kB\n`
    const file = typeof path === "string" && /^\/proc\/(\d+)\/(status|smaps_rollup)$/.exec(path)
    if (!file) return options == null ? original(path) : original(path, options)
    const pid = Number(file[1])
    if (file[2] === "smaps_rollup") throw new Error("rollup unavailable")
    reads.push(pid)
    if (pid === fakePid(12)) throw new Error("member exited")
    return `VmRSS:\t${sizes.get(pid)} kB\nVmSwap:\t2 kB\n`
  }) as typeof fs.readFileSync)
  const containers = [{ pid: fakePid(10), token: "a" }, { pid: fakePid(10), token: "overlap" }, { pid: fakePid(20), token: "b" }]
  const sample = measureCommandMemory(containers)
  expect(sample.bytes.get("a")).toBe(90 * 1024)
  expect(sample.bytes.get("overlap")).toBe(0)
  expect(sample.bytes.get("b")).toBe(22 * 1024)
  expect(reads.toSorted()).toEqual([10, 11, 12, 20, 30, 31].map(fakePid))
  expect(list).toHaveBeenCalledTimes(1)
  expect(stat).toHaveBeenCalledTimes(7)
  expect(environment).not.toHaveBeenCalledWith(fakePid(99))
  expect(environment.mock.calls.filter(([pid]) => pid === fakePid(30))).toHaveLength(1)
  expect(sample.critical).toBe(false)
  available = 500
  expect(measureCommandMemory(containers).critical).toBe(true)
})

test.skipIf(process.platform !== "linux")("forked and shared mappings contribute each member's proportional resident and swap bytes", () => {
  using _list = spyOn(linuxProcfs, "listPids").mockReturnValue([10, 11, 12].map(fakePid))
  using _stat = spyOn(linuxProcfs, "readStat").mockImplementation((pid) => ({
    kind: "content", text: `${pid} (job) R 1 ${fakePid(10)} 1 0 0 0 0 0 0 0 0 0 0 0 20 0 1 0 100`,
  }))
  using _environment = spyOn(linuxProcfs, "readEnviron").mockReturnValue({ kind: "unreadable" })
  const original = fs.readFileSync
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: readFileSync overloads return a Buffer or a string depending on options
  using _files = spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: BufferEncoding | null) => {
    if (typeof path === "string" && path.endsWith("/status")) return "VmRSS: 40000 kB\nVmSwap: 4000 kB\n"
    if (typeof path === "string" && path.endsWith("/smaps_rollup")) {
      return "Rss: 40000 kB\nPss: 16000 kB\nPss_Anon: 10000 kB\nPss_Shmem: 6000 kB\nSwap: 4000 kB\nSwapPss: 2000 kB\n"
    }
    return options == null ? original(path) : original(path, options)
  }) as typeof fs.readFileSync)
  expect(measureCommandMemory([{ pid: fakePid(10), token: "a" }]).bytes.get("a")).toBe(54000 * 1024)
})
