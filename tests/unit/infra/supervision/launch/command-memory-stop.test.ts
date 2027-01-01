import { expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { privateTemporaryRoot } from "../../../../../src/infra/platform/files/private-temporary-root.js"

import { CONTAINER_MARK_VARIABLE } from "../../../../../src/infra/process/container/container-mark.js"
import { onTermination, type TerminationDecision } from "../../../../../src/infra/process/container/process-container.js"
import { fakePid } from "../../../../helpers/fake-pid.js"
import { linuxProcfs } from "../../../../../src/infra/process/kernel/linux-procfs.js"
import { forgetMemoryStop, readMemoryStop, stopForMemory } from "../../../../../src/infra/supervision/launch/command-memory-stop.js"
import { ownedProcessBackend } from "../../../../../src/infra/supervision/launch/owned-subprocess-backend.js"

test.skipIf(process.platform !== "linux")("only a verified launch is killed, including detached workers and a concurrent fork", () => {
  const ref = { pid: fakePid(321), token: `owned:${randomUUID()}` }
  const figures = { bytes: 200, limitBytes: 100 }
  using inspect = spyOn(ownedProcessBackend, "inspect").mockReturnValue({ kind: "container", identity: "first" })
  using environment = spyOn(linuxProcfs, "readEnviron").mockReturnValue({ kind: "unreadable" })
  const signals: number[] = []
  const workers = new Set([fakePid(400)])
  using _list = spyOn(linuxProcfs, "listPids").mockImplementation(() => [...workers])
  using _stat = spyOn(linuxProcfs, "readStat").mockImplementation((pid) => workers.has(pid)
    ? { kind: "content", text: `${pid} (worker) R 1 400 1 0 0 0 0 0 0 0 0 0 0 0 20 0 1 0 100` }
    : { kind: "absent" })
  using _signal = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal === "SIGKILL") signals.push(pid)
    // The detached worker forked between the listing and its own signal.
    if (pid === fakePid(400)) workers.add(fakePid(401))
    workers.delete(pid)
    return true
  })
  expect(stopForMemory(ref, figures)).toBe(false)
  expect(readMemoryStop(ref.token)).toBeUndefined()
  environment.mockReturnValue({ kind: "content", text: `${CONTAINER_MARK_VARIABLE}=${ref.token}\0` })
  inspect.mockReturnValueOnce({ kind: "container", identity: "first" }).mockReturnValueOnce({ kind: "container", identity: "second" })
  expect(stopForMemory(ref, figures)).toBe(false)
  expect(signals).toEqual([])
  expect(readMemoryStop(ref.token)).toBeUndefined()
  const decisions: TerminationDecision[] = []
  const unsubscribe = onTermination((decision) => { decisions.push(decision) })
  try {
    expect(stopForMemory(ref, figures)).toBe(true)
    expect(signals).toEqual([-ref.pid, fakePid(400), fakePid(401)])
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({
      container: ref.pid, target: -ref.pid, signal: "SIGKILL", reason: "memory limit",
      evidence: { token: ref.token, ...figures },
      members: [{ pid: fakePid(400) }, { pid: fakePid(401) }],
    })
    expect(readMemoryStop(ref.token)).toEqual(figures)
    // A supervisor killed between owners cannot report the decision over IPC.
    // Even if the lease marker cannot be published, a later owner needs it.
    const next = { ...ref, token: `owned:${randomUUID()}` }
    const blocked = join(privateTemporaryRoot(tmpdir(), "flywheel-leases"), `${encodeURIComponent(next.token)}.memory`)
    mkdirSync(blocked)
    try {
      environment.mockReturnValue({ kind: "content", text: `${CONTAINER_MARK_VARIABLE}=${next.token}\0` })
      expect(stopForMemory(next, figures)).toBe(true)
      expect(signals.at(-1)).toBe(-next.pid)
      expect(readMemoryStop(next.token)).toEqual(figures)
      forgetMemoryStop(next.token)
      expect(readMemoryStop(next.token)).toBeUndefined()
    } finally {
      rmdirSync(blocked)
      forgetMemoryStop(next.token)
    }
  } finally {
    unsubscribe()
    forgetMemoryStop(ref.token)
  }
})
