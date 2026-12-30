import { expect, test } from "bun:test"
import { join } from "node:path"
import { NO_MODULE_RUNTIMES } from "../../../../../../src/infra/definitions/modules/module-runtime.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { toolResultMessages } from "../../../../../../src/orchestration/agent-runtime/loop/turn/agent-state.js"
import { callerToolGrant, planToolExposure } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js"
import { LOCAL_ENVIRONMENT } from "../../../../../../src/orchestration/agent-runtime/tools/environment/local-environment.js"
import type { RuntimeToolInput } from "../../../../../../src/orchestration/agent-runtime/tools/types.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { ConversationTreeStorage } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-storage.js"
import { ConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree.js"
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { testKernelToolDeps } from "../../../../../helpers/request-tool-surface.js"
import { turnDispatchHarnesses } from "../../../agent-runtime/_turn-dispatch.js"
import { bashExecution } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"

const { harness, makeContext } = turnDispatchHarnesses()
const baseline = { action: "baseline", brief: "Reduce cold starts", metric: "start", unit: "ms", direction: "lower", measure: "measure cold", checks: "verify" }
const trial = { action: "trial", idea: "lazy load" }
const status = { action: "status" }
const kernel = () => testKernelToolDeps({
  ...bashExecution(), moduleSnapshot: composeFirstPartyModules(undefined, ["workflows"]), capabilities: { available: () => true },
})

test("an assigned agent can measure without Workflows only when it holds the shell grant", async () => {
  const assigned = { ...kernel(), treeHosted: true, purpose: { kind: "subagent", renderAs: "subagent", parentToolUseId: "parent" } as const }
  const plan = (...names: string[]) => planToolExposure({ kernel: assigned, modules: NO_MODULE_RUNTIMES, granted: callerToolGrant(names) })
  const allowed = await plan("bash")
  const denied = await plan("read")
  expect(allowed.usable.has("optimize")).toBe(true)
  expect(denied.usable.has("optimize")).toBe(false)
  expect(denied.tools.get("optimize")?.description).toBe(allowed.tools.get("optimize")?.description)
})

test("the branch keeps only verified gains over its best and reuses the planned shell and frozen procedure", async () => {
  const context = makeContext()
  using cleanup = new DisposableStack()
  const store = createSqliteEventStore(join(context.executionCwd, "events.sqlite"))
  cleanup.defer(() => store.close())
  const writer = asAsyncEventWriter(store)
  const sessionId = "chat"
  const facts = createSessionFactWriter({ sessionId, writer })
  cleanup.defer(() => facts.dispose())
  const open = async (how: "create" | "open") => {
    const storage = await ConversationTreeStorage[how]({ sessionId, conversationId: sessionId, store: asAsyncEventReadSurface(store), writer })
    cleanup.defer(() => storage.dispose())
    return storage
  }
  let storage = await open("create")
  let id = 0
  const commands: string[] = []
  const directories: unknown[] = []
  let hiddenFailure: "measure" | "checks" | undefined
  let checkExit = 0
  const samples: number[] = []
  const { tools } = await planToolExposure({
    modules: NO_MODULE_RUNTIMES,
    kernel: { ...kernel(), executionEnvironment: {
      ...LOCAL_ENVIRONMENT,
      tool: (name, tool) => name !== "bash" ? tool : {
        ...tool,
        execute: async ({ command, cwd }) => {
          directories.push(cwd)
          commands.push(String(command))
          const measuring = command === baseline.measure
          const output = measuring ? `METRIC start=${samples.shift()}` : "verified"
          return { outcome: "ok", content: output, commandOutput: { output }, details: { background: false, durationMs: 1, exitCode: measuring ? 0 : checkExit, ...(hiddenFailure === (measuring ? "measure" : "checks") ? { hiddenFailure: true } : {}) } }
        },
      },
    } },
  })
  const call = async (input: RuntimeToolInput, executionCwd = context.executionCwd) => {
    const use = { id: `call-${++id}`, name: "optimize", input }
    const turn = harness({ tools, toolContext: { ...context, executionCwd, sessionId, sessionEventWriter: facts }, committedTree: () => storage.getState() })
    turn.onToolUse({ ...use, modelRequestId: "request" })
    const { toolResults } = await turn.settle([use])
    const committed = await new ConversationTree(storage).appendMessages([{ kind: "assistant", content: [{ type: "tool_use", ...use }] }, ...toolResultMessages(toolResults)])
    if (committed.kind !== "committed") throw committed.cause
    return toolResults[0]?.content.map(part => part.type === "text" ? part.text : "").join("")
  }
  expect(await call(trial)).toContain("baseline")
  expect(await call({ ...trial, measure: "substitute" })).toContain("only idea")
  samples.push(11, 10, 12)
  expect(await call(baseline)).toContain('"median":11')
  expect(commands).toEqual(["measure cold", "measure cold", "measure cold", "verify"])
  expect(await call(trial, makeContext().executionCwd)).toContain("directory or execution environment changed")
  expect(directories).toEqual([undefined, undefined, undefined, undefined])
  expect(JSON.parse(String(await call(status))).best.median).toBe(11)
  const before = await storage.getLeafId()
  samples.push(9, 9, 9)
  expect(await call(trial)).toContain("within_noise")
  // A lead between one and two spreads must hold in a second set.
  samples.push(8, 8, 8, 12, 12, 12)
  expect(await call(trial)).toContain("within_noise")
  samples.push(8, 8, 8, 9, 9, 9)
  expect(await call(trial)).toContain("within_noise")
  samples.push(6, 5, 6)
  expect(await call(trial)).toContain("gain")
  samples.push(9, 9, 9)
  expect(await call({ ...trial, idea: "still beats baseline" })).toContain("regression")
  const reopen = async () => {
    const sourceLeafId = await storage.getLeafId()
    if (!sourceLeafId) throw new Error("Missing comparison results")
    await new ConversationTree(storage).appendCompaction({ sourceLeafId, tokensBefore: 100, tokensAfter: 10, opening: [{ message: { kind: "user", content: "Continue." } }] })
    storage = await open("open")
    return JSON.parse(String(await call(status)))
  }
  expect(await reopen()).toMatchObject({ best: { median: 6 }, last: { verdict: "regression", idea: "still beats baseline", median: 9 } })
  checkExit = 2
  samples.push(1, 1, 1)
  expect(await call(trial)).toContain("checks")
  const count = commands.length
  expect(await reopen()).toMatchObject({ best: { median: 6, idea: trial.idea }, last: { verdict: "checks_failed", idea: trial.idea } })
  expect(commands).toHaveLength(count)
  samples.push(Infinity)
  expect(await call(trial)).toContain("METRIC start=Infinity")
  expect(await reopen()).toMatchObject({ best: { median: 6 }, last: { verdict: "measurement_failed" } })
  await storage.setLeafId(before)
  expect(JSON.parse(String(await call(status))).best).toMatchObject({ median: 11, spread: 2 })
  checkExit = 0
  samples.push(22)
  expect(await call({ ...baseline, cwd: "copy", direction: "higher", deterministic: true })).toContain('"median":22')
  expect(JSON.parse(String(await call(status))).last).toBeUndefined()
  samples.push(23)
  expect(await call(trial)).toContain("gain")
  expect(directories.slice(-4)).toEqual(["copy", "copy", "copy", "copy"])
  for (const step of ["measure", "checks"] as const) {
    hiddenFailure = step
    samples.push(25)
    expect(await call(trial)).toContain(`${step} did not pass`)
    expect(JSON.parse(String(await call(status))).best.median).toBe(23)
  }
})
