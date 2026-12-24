import { describe, expect, test } from "bun:test"

import { Database } from "bun:sqlite"
import { existsSync, readdirSync } from "node:fs"
import { dirname } from "node:path"

import { availabilityAuthorityDbFile } from "../../../../src/infra/platform/files/paths.js"
import { AVAILABILITY_PROTOCOL_VERSION } from "../../../../src/infra/providers/llm/access/availability-store.js"
import {
  acquireSharedProviderAvailability,
  disposeSharedProviderAvailability,
  getSharedProviderAvailability,
} from "../../../../src/orchestration/agent-runtime/llm/routing/shared-provider-availability.js"
import { runAccountShutdownBarrier, runRuntimeShutdownBarrier } from "../../../../src/orchestration/app-service/runtime/runtime-shutdown.js"
import type { RuntimeShutdownOwner, RuntimeShutdownRequest, RuntimeShutdownResult } from "../../../../src/orchestration/app-service/runtime/runtime-shutdown.js"
import { Cause, Effect, Exit } from "effect"
import { RpcTest } from "effect/rpc"
import { runtimeHandlers } from "../../../../src/orchestration/app-service/account/connections/runtime-protocol-handlers.js"
import { createOutputWatches } from "../../../../src/orchestration/app-service/account/projects/output-watches.js"
import { RuntimeProtocolError, RuntimeProtocolRpc } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { temporaryDirectories } from "../../../helpers/directories.js"

/** An owner whose interruption request and settlement the case drives by hand,
 *  so every gate below is a deterministic step instead of a sleep. */
interface DrivenOwner extends RuntimeShutdownOwner {
  readonly requests: () => number
  readonly settle: () => void
  readonly failSettlement: (error: Error) => void
}

function drivenOwner(owner: string, journal: string[]): DrivenOwner {
  let requests = 0
  let resolveSettlement = (): void => {}
  let rejectSettlement = (_error: Error): void => {}
  const settlement = new Promise<void>((resolve, reject) => {
    resolveSettlement = resolve
    rejectSettlement = reject
  })
  return {
    owner,
    requestInterruption: () => { requests += 1; journal.push(`request:${owner}`) },
    settled: () => { journal.push(`join:${owner}`); return settlement },
    requests: () => requests,
    settle: () => { journal.push(`settled:${owner}`); resolveSettlement() },
    failSettlement: (error) => { journal.push(`unsafe:${owner}`); rejectSettlement(error) },
  }
}

/** An owner that is already settled by the time it is asked. */
function quiescentOwner(owner: string, journal: string[]): RuntimeShutdownOwner {
  return {
    owner,
    requestInterruption: () => { journal.push(`request:${owner}`) },
    settled: async () => { journal.push(`settled:${owner}`) },
  }
}

/** The diagnostic timer, captured instead of scheduled: a case fires it when it
 *  chooses, and a case that passes it and never fires it has no timer at all. */
function capturedDiagnosticTimer() {
  let pending: (() => void) | null = null
  let arms = 0
  return {
    set: (fire: () => void) => { arms += 1; pending = fire; return () => { pending = null } },
    fire: () => { const fire = pending; pending = null; fire?.() },
    arms: () => arms,
  }
}

const PENDING = "pending" as const

/** Drains the microtask queue, then reports the barrier's outcome or PENDING.
 *  A barrier that is still pending after the queue drains is blocked on an
 *  owner's settlement, which is the only thing that can resolve it. */
async function outcomeOrPending(run: Promise<RuntimeShutdownResult>): Promise<RuntimeShutdownResult | typeof PENDING> {
  for (let hop = 0; hop < 32; hop += 1) await Promise.resolve()
  return await Promise.race([run, Promise.resolve(PENDING)])
}

describe("runRuntimeShutdownBarrier interruption and settlement", () => {
  test("account shutdown joins openings, flushes writers, then closes projects and shared resources", async () => {
    const journal: string[] = []
    const result = await runAccountShutdownBarrier({
      closeAdmission: () => { journal.push("close-admission") },
      joinOpenings: async () => { journal.push("join-openings") },
      flushWriters: async () => { journal.push("flush-writers") },
      projectBarriers: [async () => { journal.push("project-barrier") }],
      closeSharedResources: async () => { journal.push("shared-resources") },
    })

    expect(result).toEqual({ kind: "settled" })
    expect(journal).toEqual(["close-admission", "join-openings", "flush-writers", "project-barrier", "shared-resources"])
  })

  test("account shutdown lets every project close to its own bound before it reports the ones that failed", async () => {
    const later = Promise.withResolvers<void>()
    const journal: string[] = []
    const run = runAccountShutdownBarrier({
      closeAdmission() {},
      joinOpenings: async () => {},
      flushWriters: async () => {},
      projectBarriers: [
        async () => { throw new Error("recovery failed") },
        () => later.promise.then(() => { journal.push("sibling closed") }),
      ],
      closeSharedResources: async () => { journal.push("shared-resources") },
    })
    let reported = false
    void run.then(() => { reported = true })
    await Bun.sleep(1)
    expect(reported).toBe(false)

    later.resolve()
    const result = await run
    expect(journal).toEqual(["sibling closed"])
    expect(result.kind).toBe("blocked")
    if (result.kind !== "blocked") throw new Error("account shutdown settled")
    expect(result.stage).toBe("project-barriers")
    if (!(result.error instanceof AggregateError)) throw new TypeError("the failures were not reported together")
    expect(result.error.errors.map((error: Error) => error.message)).toEqual(["recovery failed"])
  })

  test("closes admission first, then joins every phase's settlement in declared order", async () => {
    const journal: string[] = []

    const result = await runRuntimeShutdownBarrier({
      closeAdmission: () => { journal.push("close-admission") },
      owners: {
        "stop-runners": [quiescentOwner("runners", journal)],
        "flush-durable-state": [quiescentOwner("writer", journal)],
        "dispose-availability": [quiescentOwner("availability", journal)],
        "drain-clients": [quiescentOwner("clients", journal)],
        "close-client-streams": [quiescentOwner("streams", journal)],
        "release-state": [quiescentOwner("state", journal)],
      },
      setDiagnosticTimer: capturedDiagnosticTimer().set,
    })

    expect(result).toEqual({ kind: "settled" })
    expect(journal).toEqual([
      "close-admission",
      "request:runners", "settled:runners",
      "request:writer", "settled:writer",
      "request:availability", "settled:availability",
      "request:clients", "settled:clients",
      "request:streams", "settled:streams",
      "request:state", "settled:state",
    ])
  })

  test("a failed interruption request still joins settlement and blocks later phases", async () => {
    const journal: string[] = []
    const unreachable: RuntimeShutdownOwner = {
      owner: "runners",
      requestInterruption: () => { throw new Error("cannot signal the runner pool") },
      settled: async () => { journal.push("join:runners") },
    }

    const result = await runRuntimeShutdownBarrier({
      owners: {
        "stop-runners": [unreachable],
        "release-state": [quiescentOwner("state", journal)],
      },
      setDiagnosticTimer: capturedDiagnosticTimer().set,
    })

    expect(result.kind).toBe("blocked")
    if (result.kind !== "blocked") return
    expect(result.phase).toBe("stop-runners")
    expect(result.failures.map((failure) => [failure.kind, failure.owner])).toEqual([["interruption-request-failed", "runners"]])
    expect(journal).toEqual(["join:runners"])
  })

  test("every sibling settlement in a phase is joined even after one sibling settles unsafely", async () => {
    const journal: string[] = []
    const first = drivenOwner("runners-a", journal)
    const second = drivenOwner("runners-b", journal)

    const run = runRuntimeShutdownBarrier({
      owners: {
        "stop-runners": [first, second],
        "release-state": [quiescentOwner("state", journal)],
      },
      setDiagnosticTimer: capturedDiagnosticTimer().set,
    })
    expect(await outcomeOrPending(run)).toBe(PENDING)
    expect(journal.slice(0, 2)).toEqual(["request:runners-a", "request:runners-b"])

    first.failSettlement(new Error("runner pool a wedged"))
    expect(await outcomeOrPending(run)).toBe(PENDING)

    second.settle()
    const result = await run

    expect(result).toMatchObject({
      kind: "blocked",
      phase: "stop-runners",
      failures: [{ kind: "settled-unsafe", owner: "runners-a" }],
    })
    expect(journal).not.toContain("request:state")
  })

  test("the diagnostic deadline repeats the interruption request and cannot resolve the join", async () => {
    const journal: string[] = []
    const runners = drivenOwner("runners", journal)
    const timer = capturedDiagnosticTimer()

    const run = runRuntimeShutdownBarrier({
      owners: {
        "stop-runners": [runners],
        "release-state": [quiescentOwner("state", journal)],
      },
      diagnosticIntervalMs: 5,
      setDiagnosticTimer: timer.set,
    })
    expect(await outcomeOrPending(run)).toBe(PENDING)
    expect(journal).toEqual(["request:runners", "join:runners"])

    timer.fire()

    expect(runners.requests()).toBe(2)
    expect(timer.arms()).toBe(2)
    expect(await outcomeOrPending(run)).toBe(PENDING)
    expect(journal).not.toContain("request:state")

    runners.settle()

    expect(await run).toEqual({ kind: "settled" })
  })

  test("reentrant, concurrent and later shutdown requests share a single run", async () => {
    const journal: string[] = []
    const runners = drivenOwner("runners", journal)
    let reentered = false
    let nested: Promise<RuntimeShutdownResult> | undefined
    const request = {
      closeAdmission: () => {
        if (reentered) return
        reentered = true
        nested = runRuntimeShutdownBarrier(request)
      },
      owners: { "stop-runners": [runners], "release-state": [quiescentOwner("state", journal)] },
      setDiagnosticTimer: capturedDiagnosticTimer().set,
    } satisfies RuntimeShutdownRequest

    const first = runRuntimeShutdownBarrier(request)
    expect(runRuntimeShutdownBarrier(request)).toBe(first)
    expect(await outcomeOrPending(first)).toBe(PENDING)
    runners.settle()

    expect(nested).toBe(first)
    expect(await first).toEqual({ kind: "settled" })
    expect(runRuntimeShutdownBarrier(request)).toBe(first)
    expect(journal).toEqual(["request:runners", "join:runners", "settled:runners", "request:state", "settled:state"])
  })
})

/** The error message a client reads when the project's query fails with
 *  `message`, as the registered runtime RPC carries it. */
async function wireErrorOf(message: string): Promise<string> {
  const failing = async (): Promise<never> => { throw new Error(message) }
  const project = { client: { subscribe: () => () => {}, query: failing, dispatch: failing, disconnect: () => {} }, outputWatches: createOutputWatches({ onUnionChange: () => {} }) }
  const exit = await Effect.runPromiseExit(Effect.scoped(Effect.gen(function*() {
    const client = yield* RpcTest.makeClient(RuntimeProtocolRpc)
    return yield* client.RuntimeQuery({ type: "snapshot" })
  })).pipe(Effect.provide(runtimeHandlers(project, { debug() {}, info() {}, error() {}, warn() {} }, { version: "0.1.0" }))))
  if (!Exit.isFailure(exit)) throw new Error("the query did not fail")
  const error = Cause.squash(exit.cause)
  if (!(error instanceof RuntimeProtocolError)) throw new TypeError("the query did not fail with a protocol error")
  return error.message
}

describe("a protocol error on the wire", () => {
  test("truncates a 10KB error message to at most 1024 chars plus a marker", async () => {
    expect(await wireErrorOf("x".repeat(10_000))).toBe(`${"x".repeat(1024)}… [truncated 8976 chars]`)
  })

  test("passes a message at the limit through unchanged", async () => {
    const message = "x".repeat(1024)
    expect(await wireErrorOf(message)).toBe(message)
  })
})

describe("shared availability authority lifecycle", () => {
  const temporaryDirectory = temporaryDirectories()

  test("acquisition creates one authority that follows the installed providers across config reloads", async () => {
    const userDataRoot = temporaryDirectory("flywheel-availability-lifecycle-")
    const dbFile = availabilityAuthorityDbFile(userDataRoot, AVAILABILITY_PROTOCOL_VERSION)
    try {
      await disposeSharedProviderAvailability()
      let installed: readonly string[] = ["openai_api"]
      const owner = acquireSharedProviderAvailability(userDataRoot, () => installed)
      expect(existsSync(dbFile)).toBe(true)
      expect(getSharedProviderAvailability()).toBe(owner)

      expect(acquireSharedProviderAvailability(userDataRoot, () => ["openai_api"])).toBe(owner)
      const db = new Database(dbFile, { readonly: true })
      try {
        expect(db.query<{ name: string }, []>(`select name from sqlite_master where type = 'table' order by name`).all().map((row) => row.name))
          .toEqual(["availability_authority", "availability_state"])
      } finally {
        db.close()
      }

      // The first selection finds the authority already there: it reads the
      // accounts it is bound to and creates no file of its own.
      const entries = readdirSync(dirname(dbFile)).sort()
      owner.forCandidates("default", [{ kind: "singleton", providerId: "openai_api", spendMode: "direct_api" }]).refreshProjection()
      expect(readdirSync(dirname(dbFile)).sort()).toEqual(entries)

      const select = () => owner.forCandidates("default", [{ kind: "singleton", providerId: "ollama", spendMode: "direct_api" }]).refreshProjection()
      expect(select).toThrow("Unknown installed access provider id: ollama")
      installed = ["openai_api", "ollama"]
      expect(select).not.toThrow()
      installed = ["openai_api"]
      expect(select).toThrow("Unknown installed access provider id: ollama")
    } finally {
      await disposeSharedProviderAvailability()
    }
  })
})
