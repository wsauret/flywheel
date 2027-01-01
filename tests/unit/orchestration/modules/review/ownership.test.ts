import { expect, test } from "bun:test"
import { join } from "node:path"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { createBashDefinition } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import { capabilityAccessHolding, makeContext } from "../../agent-runtime/tools/_fixtures.js"
import { bashExecution, commandOutputOps, dispatchTool, makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "../../agent-runtime/tools/bash/_bash-fixtures.js"

const temporary = temporaryDirectories()

test("a background add belongs to the caller and its resolved folder, only on process exit", async () => {
  const exit = Promise.withResolvers<OwnedExit>()
  const events: string[] = []
  const ended = Promise.withResolvers<void>()
  const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => ended.resolve() })
  const tool = createBashDefinition({ ...bashExecution(registry), operations: commandOutputOps("") })
  const root = temporary("capture-")
  const context = makeContext({
    executionCwd: root, sessionId: "child", scratchDir: root,
    capabilityAccess: capabilityAccessHolding(["background-commands"]),
    spawnOwned: ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise })).spawnOwned,
    repositoryObservers: () => [{
      checkout: async ({ sessionId, cwd }) => {
        events.push(sessionId, cwd)
        return async code => { events.push(`exit ${code}`) }
      },
    }],
  })
  try {
    const result = await dispatchTool(tool, { command: "git worktree add -b task ../task", cwd: "nested", background: true }, context)
    expect(result.details).toMatchObject({ background: true })
    expect(events).toEqual(["child", join(root, "nested")])
  } finally {
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" })
    await ended.promise
  }
  expect(events.at(-1)).toBe("exit 0")
})
