import { describe, expect, test } from "bun:test"
import { createReleaseAdmission } from "../../../../../../src/orchestration/app-service/account/projects/project-control-runtime.js"
import { createProjectControlClient } from "../../../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { fixture as generationFixture, settle } from "../../_executor-generations-fixture.js"
import { executionAskerOf } from "../../../../../../src/orchestration/app-service/executor/project-executor-generations.js"
import { fixture, privateExecutor } from "../../_project-control-client-fixture.js"

describe("project control release admission", () => {
  test("new input invalidates an in-flight idle report and a reserved release refuses later input", async () => {
    const admission = createReleaseAdmission()
    const { options } = fixture()
    const writing = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const client = createProjectControlClient({
      ...options,
      admitMutation: admission.enter,
      state: { ...options.state, sessions: {
        ...options.state.sessions,
        async updateLifecycleState(id, state) {
          writing.resolve()
          await finish.promise
          return options.state.sessions.updateLifecycleState(id, state)
        },
      } },
    })
    const report = Promise.withResolvers<boolean>()
    try {
      const checking = admission.reserve(() => report.promise)
      await client.dispatch({ type: "chat.open", sessionId: "one" })
      report.resolve(true)
      expect(await checking).toBeUndefined()
      const activation = client.dispatch({ type: "session.activate", sessionId: "one" })
      await writing.promise
      expect(await admission.reserve(async () => true)).toBeUndefined()
      finish.resolve()
      expect((await activation).ok).toBe(true)
      const resume = await admission.reserve(async () => true)
      await expect(client.dispatch({ type: "chat.open" })).rejects.toThrow("closing")
      resume?.()
      expect((await client.dispatch({ type: "chat.open" })).ok).toBe(true)
    } finally {
      finish.resolve()
      await client.close()
    }
  })

  test("an open tab parked behind another project's replacement hold lets an idle project release", async () => {
    const f = generationFixture({ replacementRequested: () => true })
    const admission = createReleaseAdmission()
    const executor = privateExecutor()
    const client = createProjectControlClient({
      ...fixture().options,
      executionPaused: () => !!f.generations.current.recovery,
      restartScheduled: () => f.generations.restartScheduled,
      admitMutation: admission.enter,
      executor: {
        ...executor.client,
        async dispatch(command) {
          const record = await f.generations.serving(executionAskerOf(command))
          return (await record.owner.ready).dispatch(command)
        },
      },
    })
    try {
      await settle()
      f.latest().wedge(31_000)
      await settle()
      expect(f.generations.current.recovery).toBeDefined()
      const activation = client.dispatch({ type: "session.activate", sessionId: "one" })
      await f.clock.advance(60_000)
      expect(f.generations.restartScheduled).toBe(false)
      expect(await admission.reserve(async () => f.generations.replacementHold() === undefined)).toBeFunction()
      await f.generations.close()
      await expect(activation).rejects.toThrow("closing")
    } finally {
      await f.generations.close()
      await client.close()
      await executor.bus.clear()
    }
  })
})
