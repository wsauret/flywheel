import assert from "node:assert/strict"
import { test } from "node:test"

import { createClientActions } from "../actions.js"
import { fakeSessionView } from "../../app/client-context-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"

const flush = async () => { for (let index = 0; index < 20; index += 1) await Promise.resolve() }

test("Reconnect after release asks the editor to open the project instead of redialing the panel", async () => {
  const calls: string[] = []
  const session = fakeSessionView({ sessionId: "chat-1" })
  const actions = createClientActions({
    session,
    connection: fakeRuntimeConnection({}, {
      health: { kind: "faulted", since: 0, refusal: { kind: "project-released" } },
      reconnect: () => { calls.push("panel") },
    }),
    capabilities: { commands: { has: () => true, run: async (id) => { calls.push(id) } } },
    report: () => {},
    captureSurfaceOpener: () => () => {},
  })
  try {
    actions.reconnect()
    await flush()
    assert.deepEqual(calls, ["flywheel.reconnect"])
  } finally {
    session.workspace.dispose()
  }
})

test("a row's file opens in the directory that its call ran in, after the chat moved", async () => {
  const opened: [string, string][] = []
  const actions = createClientActions({
    session: fakeSessionView({ sessionId: "chat-1", executionCwd: "/project/.worktrees/w" }),
    connection: fakeRuntimeConnection(),
    capabilities: { openFile: async (path, executionCwd) => { opened.push([path, executionCwd]) } },
    report: () => {},
    captureSurfaceOpener: () => () => {},
  })
  actions.openFile("src/a.ts", "/project")
  actions.openFile("src/b.ts", undefined)
  await flush()
  assert.deepEqual(opened, [["src/a.ts", "/project"], ["src/b.ts", "/project/.worktrees/w"]])
})
