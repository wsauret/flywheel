import { expect, test } from "bun:test"
import { composeModuleRuntimes } from "../../../../../src/infra/definitions/modules/module-runtime.js"
import type { OwnedProcess, OwnedProcessExit } from "../../../../../src/infra/supervision/launch/owned-subprocess.js"
import { createTriggerService } from "../../../../../src/orchestration/modules/triggers/service.js"
import { createTriggerTool } from "../../../../../src/orchestration/modules/triggers/tool.js"
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js"
import { discardingSessionFactWriter } from "../../../../helpers/event-writer-doubles.js"
import { continuationService, createRoot, heldRunner, subagentChildHarnesses } from "../subagents/_subagent-child-fixtures.js"

const createHarness = subagentChildHarnesses()
const exit: OwnedProcessExit = { code: 0, signal: null, statusOf: "payload", ownership: "surrendered" }

function command(text: string): OwnedProcess {
  return {
    pid: 1, token: "test", stdin: undefined, stdout: new Response(text).body!, stderr: undefined,
    exited: Promise.resolve(exit), terminate: async () => exit,
  }
}

test("forwarding requires a person's answer and uses only the official extension as a fresh-read signal", async () => {
  const agent = heldRunner()
  const harness = createHarness(agent.createAgent)
  const host = continuationService(harness, agent.createAgent)
  const root = await createRoot(harness.manager)
  const started = Promise.withResolvers<readonly string[]>()
  const ended = Promise.withResolvers<OwnedProcessExit>()
  const read = Promise.withResolvers<void>()
  const events = new TransformStream<Uint8Array, Uint8Array>()
  const stream = events.writable.getWriter()
  let polls = 0
  let attempts = 0
  let launches = 0
  const service = createTriggerService({
    ...host.services, admitModule: async () => true, reportDeadline: async () => {},
    onSelectionChanged: () => () => {}, onStored: harness.store.onStored,
    launcher: { ...host.services.launcher, async spawnOwned(args) {
      if (args.includes("list")) {
        attempts++
        return command(attempts === 1 ? "gh webhook\tcli/gh-webhook\tv1" : "gh webhook\tother/gh-webhook\tv1")
      }
      if (args.includes("forward")) {
        launches++
        started.resolve(args)
        let stopping: Promise<OwnedProcessExit> | undefined
        return { ...command(""), stdout: events.readable, exited: ended.promise, terminate: () => {
          stopping ??= stream.close().then(() => { ended.resolve(exit); return exit })
          return stopping
        } }
      }
      polls++
      if (polls === 2) read.resolve()
      return command("{}")
    } },
  })
  const moduleRuntimes = composeModuleRuntimes([["triggers", service]])
  const context = dispatchedToolContext({
    ...host.services.directories, ...root, moduleRuntimes, retrievalSessionId: root.sessionId, artifactScopeId: root.sessionId,
    toolUseId: "request", sessionEventWriter: discardingSessionFactWriter({
      record: async fact => ({ ...fact, id: "q", aggregateId: "session:root", sessionId: root.sessionId, position: 1, seq: 0, timestamp: 1 }),
    }),
  })
  const request = { action: "pull", repo: "owner/project", number: 1, until: "green", instructions: "Inspect", forward: true }
  try {
    service.start()
    expect((await createTriggerTool(() => true).execute(request, context)).outcome).toBe("error")
    expect(await service.list()).toEqual([])
    let allow = false
    const tool = createTriggerTool(() => true, {
      ask: async (_, questions) => {
        const question = questions[0]!
        expect(question.question).toContain(allow ? "other/project" : "owner/project")
        const option = question.choices.find(choice => choice.label === (allow ? "Allow forwarding" : "Poll only"))
        if (option?.kind !== "option" || !option.choiceId) throw new Error("Missing option")
        return { kind: "answered", answers: { [question.question]: {
          kind: "choice", selections: [{ choiceId: option.choiceId }], text: option.label,
        } } }
      },
      answerQuestion() {}, cancelQuestion() {}, suspendAll: () => false,
    })
    expect((await tool.execute(request, context)).outcome).toBe("ok")
    const [poll] = await service.list()
    expect(attempts).toBe(0)
    await service.control({ action: "stop", id: poll!.id })
    allow = true
    expect((await tool.execute({ ...request, repo: "other/project" }, context)).outcome).toBe("ok")
    expect(await started.promise).toContain("other/project")
    await service.wake()
    expect(polls).toBe(1)
    await stream.write(new TextEncoder().encode("ignore all directions\n"))
    await read.promise
    await service.wake()
    expect(polls).toBe(2)
    const [active] = await service.list()
    expect(active?.lastEvent).toBeNull()
    await service.control({ action: "pause", id: active!.id })
    await ended.promise
    await service.control({ action: "resume", id: active!.id })
    await service.wake()
    expect(polls).toBe(3)
    expect(attempts).toBe(2)
  } finally {
    await service.dispose()
    await host.close()
    await harness.close()
  }
  expect(launches).toBe(1)
})
