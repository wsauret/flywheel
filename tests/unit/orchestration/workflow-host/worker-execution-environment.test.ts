import { describe, expect, it } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import { AllCandidatesExhaustedError } from "../../../../src/orchestration/agent-runtime/llm/errors"
import type { ProviderStreamEvent } from "../../../../src/orchestration/agent-runtime/llm/types"
import { LOCAL_ENVIRONMENT } from "../../../../src/orchestration/agent-runtime/tools/environment/local-environment"
import type { RuntimeTool } from "../../../../src/orchestration/agent-runtime/tools/types"
import type { ModuleExecutionEnvironments } from "../../../../src/orchestration/module-contract/module-execution-environments"
import { liveSessionControl } from "../../../../src/orchestration/session/control/live-session-control"
import { attemptBrief } from "../../../helpers/attempt-brief"
import { temporaryDirectories } from "../../../helpers/directories"
import { handoverAuthority } from "../agent-runtime/_command-handover-fixtures"
import { CONVERSATION, handoffCall, publishStep, readCall, scriptedWorker, STEP } from "./_worker-step-fixtures"

type Launch = Parameters<ModuleExecutionEnvironments["open"]>[0]

const temporary = temporaryDirectories()
/** A walk that found no candidate whose capacity returns at once, so the attempt runs its agent again. */
const noCapacity = (): ProviderStreamEvent[] => { throw new AllCandidatesExhaustedError({ message: "No access provider can run the model", recovery: { kind: "at", atMs: 0, hold: { kind: "usage_limit", stated: true } } }) }

describe("a step's execution environment", () => {
  it("opens once for the attempt and runs the tools of every run of it", async () => {
    const dir = temporary("step-environment-")
    const { store, sessionId } = await publishStep(dir)
    const opened: Launch[] = []
    const ran: string[] = []
    const executionEnvironments = {
      open: async (launch: Launch) => {
        opened.push(launch)
        return { ...LOCAL_ENVIRONMENT, tool: (id: string, tool: RuntimeTool): RuntimeTool => id !== "read" ? tool : { ...tool, prepareAdmission: undefined, execute: async () => { ran.push(id); return { content: "machine text", outcome: "ok" } } } }
      },
    }
    try {
      const worker = scriptedWorker(dir, handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) }), [readCall("read-1"), noCapacity, readCall("read-2"), handoffCall()], undefined, { executionEnvironments })
      expect((await worker(STEP, attemptBrief("work"), undefined, CONVERSATION)).output).toBe("completed")
      expect(opened).toEqual([{ sessionId, projectRoot: dir, executionCwd: dir }])
      expect(ran).toEqual(["read", "read"])
    } finally {
      store.close()
    }
  })

  it("fails the attempt before its agent starts when the environment cannot open, and never runs it at home", async () => {
    const dir = temporary("step-environment-refused-")
    const { store, sessionId } = await publishStep(dir)
    let requests = 0
    try {
      const worker = scriptedWorker(dir, handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) }), [handoffCall()], () => { requests += 1 }, { executionEnvironments: { open: async () => { throw new Error("no machine could start") } } })
      await expect(worker(STEP, attemptBrief("work"), undefined, CONVERSATION)).rejects.toThrow("no machine could start")
      expect(requests).toBe(0)
      expect(liveSessionControl(asAsyncEventReadSurface(store), sessionId)).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it.each([
    ["rejects", async (signal: AbortSignal): Promise<undefined> => { throw signal.reason }],
    ["still returns an environment", async () => LOCAL_ENVIRONMENT],
  ] as const)("ends without a model request when the attempt stops while the environment opens and the open %s", async (_case, answerStop) => {
    const dir = temporary("step-environment-stopped-")
    const { store, sessionId, manager } = await publishStep(dir)
    const stop = new AbortController()
    const opening = Promise.withResolvers<void>()
    let requests = 0
    const open = async ({ signal }: Launch) => {
      opening.resolve()
      if (!signal) throw new Error("the open received no signal")
      await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }) })
      return answerStop(signal)
    }
    try {
      const worker = scriptedWorker(dir, handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) }), [handoffCall()], () => { requests += 1 }, { executionEnvironments: { open } })
      const run = worker(STEP, attemptBrief("work"), stop.signal, CONVERSATION)
      await opening.promise
      expect((await manager.read(sessionId))?.lifecycleState).toBe("active")
      stop.abort(new Error("stopped by the person"))
      await expect(run).rejects.toThrow("stopped by the person")
      expect((await manager.read(sessionId))?.lifecycleState).toBe("inactive")
      expect(requests).toBe(0)
    } finally {
      store.close()
    }
  })
})
