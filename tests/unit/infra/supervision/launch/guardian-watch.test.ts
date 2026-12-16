import { describe, expect, spyOn, test } from "bun:test"

import { posixGuardianReads, watchGuardian } from "../../../../../src/infra/supervision/launch/guardian-watch.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import type { ProcessIdentity } from "../../../../../src/infra/process/container/process-container.js"

describe("guardian watch", () => {
  const GUARDIAN = "4242 4242 1700000000.000001"
  test("reports a free pid once without probing its identity", async () => {
    const losses: string[] = []
    const cancel = watchGuardian({
      pid: 4242,
      identity: GUARDIAN,
      alive: () => false,
      identify: () => expect.unreachable("a free pid has no identity"),
      onLost: ({ reason }) => { losses.push(reason) },
      intervalMs: 1,
    })
    try {
      await Bun.sleep(10)
      expect(losses).toEqual(["guardian pid is free"])
    } finally {
      cancel()
    }
  })

  test("reports an exited guardian even while it holds its pid", async () => {
    const lost = Promise.withResolvers<string>()
    const cancel = watchGuardian({
      pid: 4242,
      identity: GUARDIAN,
      alive: () => true,
      identify: () => ({ kind: "absent" }),
      onLost: ({ reason }) => { lost.resolve(reason) },
      intervalMs: 1,
    })
    try {
      expect(await lost.promise).toBe("guardian exited")
    } finally {
      cancel()
    }
  })
})

describe("a guardian identity probe that does not answer", () => {
  const GUARDIAN = "4242 4242 1700000000.000001"
  const UNPROVEN: ProcessIdentity = { kind: "unproven" }
  const GUARDIAN_ITSELF: ProcessIdentity = { kind: "process", identity: GUARDIAN }
  const UNANSWERED = "the process guardian's identity probe did not answer; the container stays and the next check asks again"
  const UNANSWERED_AGAIN = "the process guardian's identity probe did not answer again"

  test("keeps watching across unanswered checks and counts their repeats only on cancellation", async () => {
    const answers = [GUARDIAN_ITSELF, UNPROVEN, UNPROVEN, GUARDIAN_ITSELF, UNPROVEN, GUARDIAN_ITSELF]
    const warn = spyOn(Log.create({ service: "command-supervisor" }), "warn")
    const losses: string[] = []
    const read = Promise.withResolvers<void>()
    let next = 0
    const cancel = watchGuardian({
      pid: 4242,
      identity: GUARDIAN,
      alive: () => true,
      identify: () => {
        const answer = answers[next] ?? GUARDIAN_ITSELF
        next += 1
        if (next >= answers.length) read.resolve()
        return answer
      },
      onLost: ({ reason }) => { losses.push(reason); read.resolve() },
      intervalMs: 1,
    })
    try {
      await read.promise
      expect(losses).toEqual([])
      expect(warn.mock.calls).toEqual([[UNANSWERED, { guardianPid: 4242, expectedIdentity: GUARDIAN }]])
      cancel()
      expect(warn.mock.calls).toEqual([
        [UNANSWERED, { guardianPid: 4242, expectedIdentity: GUARDIAN }],
        [UNANSWERED_AGAIN, { guardianPid: 4242, count: 2, windowMs: expect.any(Number) }],
      ])
    } finally {
      cancel()
      warn.mockRestore()
    }
  })
})

describe("POSIX guardian reads", () => {
  const failKill = (code: string) => () => { throw Object.assign(new Error(code), { code }) }

  test("reads the guardian's pid as free only when signal zero proves it", () => {
    const kill = spyOn(process, "kill")
    try {
      kill.mockImplementation(failKill("EPERM"))
      expect(posixGuardianReads.alive(4242)).toBe(true)
      kill.mockImplementation(failKill("ESRCH"))
      expect(posixGuardianReads.alive(4242)).toBe(false)
    } finally {
      kill.mockRestore()
    }
  })

  test.skipIf(process.platform === "win32")("identifies the guardian from the kernel, and a free pid as absent", () => {
    expect(posixGuardianReads.identify(process.pid).kind).toBe("process")
    // A pid no process holds: pid_max on every supported platform is far below it.
    expect(posixGuardianReads.identify(2_000_000_000)).toEqual({ kind: "absent" })
  })
})
