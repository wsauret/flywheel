import { expect, test } from "bun:test"
import type { Schema } from "effect"
import { createProjectTaskRunner } from "../../../../../../src/orchestration/app-service/account/projects/account-module-services.js"
import { ProjectExecutionStopping } from "../../../../../../src/orchestration/app-service/executor/project-execution-channel.js"

const TASK = { module: "probe", task: "work", input: null }

/** A runner over a project whose opened runtimes end the task one after the other. */
function runner(...ends: readonly (() => Promise<Schema.Json>)[]) {
  const stopping = new AbortController()
  let opened = 0
  const run = createProjectTaskRunner({
    stopping: stopping.signal,
    async open() {
      const end = ends[opened++]
      if (end === undefined) throw new Error("Account service is closing")
      return { runTask: end }
    },
  })
  return { run, stopping, opened: () => opened }
}

test("a task that a close of its project cut runs again in the project that opens next, and a failure of the task does not", async () => {
  const closing = runner(async () => { throw new ProjectExecutionStopping() }, async () => "done")
  expect(await closing.run("/work/app", TASK, new AbortController().signal)).toBe("done")
  expect(closing.opened()).toBe(2)
  const failing = runner(async () => { throw new Error("No model is signed in.") }, async () => "done")
  await expect(failing.run("/work/app", TASK, new AbortController().signal)).rejects.toThrow("No model is signed in.")
  expect(failing.opened()).toBe(1)
})

test("a stop of the account service does not end a task as failed, so its module can go on with it at the next start", async () => {
  const { run, stopping } = runner(async () => { stopping.abort(); throw new ProjectExecutionStopping() })
  const module = new AbortController()
  let settled = false
  const task = run("/work/app", TASK, module.signal).finally(() => { settled = true })
  void task.catch(() => {})
  await Bun.sleep(0)
  expect(settled).toBe(false)
  module.abort(new Error("Flywheel is stopping."))
  await expect(task).rejects.toThrow("Flywheel is stopping.")
})

test("withdrawal releases a task while its project is still opening", async () => {
  const pending = Promise.withResolvers<{ runTask(): Promise<string> }>()
  const run = createProjectTaskRunner({ open: () => pending.promise, stopping: new AbortController().signal })
  const module = new AbortController()
  const task = run("/work/app", TASK, module.signal).catch((error: Error) => error.message)
  module.abort(new Error("removed"))
  expect(await Promise.race([task, Bun.sleep(0).then(() => "still waiting")])).toBe("removed")
  let started = false
  pending.resolve({ runTask: async () => { started = true; return "done" } })
  await Bun.sleep(0)
  expect(started).toBe(false)
})
