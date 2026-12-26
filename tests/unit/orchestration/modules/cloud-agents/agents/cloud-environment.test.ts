import { expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { EnvironmentUnavailable, fromStreamError } from "../../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js"
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js"
import { FileReadLedger } from "../../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js"
import { createCloudEnvironment } from "../../../../../../src/orchestration/modules/cloud-agents/agents/cloud-environment.js"
import { MachineChanged, type AgentMachine } from "../../../../../../src/orchestration/modules/cloud-agents/agents/life/agent-machine.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js"
import { testKernelToolDeps } from "../../../../../helpers/request-tool-surface.js"
import { bashExecution } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"

const directory = temporaryDirectories()

/** An environment whose machine never starts, unless `agent` says something else. */
function environment(agent: Partial<AgentMachine> = {}) {
  const never = (): Promise<never> => new Promise(() => {})
  return createCloudEnvironment({
    projectRoot: "/project", userDataRoot: "/account", release: () => {},
    agent: {
      workTree: "/project", begin: () => {}, failure: undefined, inspect: never, call: never, news: () => undefined, continues: async () => {}, leaves: () => {},
      leftBehind: async () => undefined, land: never, kept: () => ({ files: [] }), release: async () => {}, ...agent,
    },
  })
}
const kernel = testKernelToolDeps({ sessionId: "agent", backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }) })
const bash = createBashDefinition(bashExecution())
const context = dispatchedToolContext({ executionCwd: "/project", projectRoot: "/project", userDataRoot: "/account", sessionId: "agent", artifactScopeId: "agent", retrievalSessionId: "agent", scratchDir: "/scratch", readLedger: new FileReadLedger(), capabilityAccess: { available: () => true, admit: async () => { throw new Error("not asked") } } })

test("the agent's facts state the machine, and no model request waits for it", async () => {
  const made = environment()
  expect(made.label).toBe("cloud")
  expect(await made.facts("/project/src")).toEqual({ kind: "environment", workingDirectory: "/project/src", isGitRepo: true, isWorktree: false, platform: "linux", shell: "bash", osVersion: "Linux", remote: true })
  const { envBlock } = await made.snapshot({ projectRoot: "/project", executionCwd: "/project" }, async () => ({ envBlock: `Repo snapshot: a.txt\nArchitecture: ${process.arch}` }))
  expect(envBlock).toBe("Repo snapshot: a.txt\nArchitecture: arm64")
})

test("a child in a directory that only the machine has reads the block of the nearest directory here", async () => {
  const workTree = directory("cloud-environment-")
  mkdirSync(join(workTree, "src"))
  const { envBlock } = await environment({ workTree }).snapshot({ projectRoot: workTree, executionCwd: join(workTree, "src", "new", "deep") }, async ({ executionCwd }) => ({ envBlock: executionCwd }))
  expect(envBlock).toBe(join(workTree, "src"))
})

test("an agent that gets no machine any more fails at its next model request with the reason, which no model route reads as its own failure", async () => {
  const error: unknown = await environment({ failure: new Error("AWS refuses the identity.") }).facts("/project").catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(EnvironmentUnavailable)
  expect(error).toHaveProperty("message", "AWS refuses the identity.")
  expect(() => fromStreamError(error)).toThrow(EnvironmentUnavailable)
})

test("a tool on the machine sends a model the same bytes as on the project's computer", () => {
  const { name, description, inputSchema } = bash
  const own = environment().tool("bash", bash, kernel)
  expect({ name: own.name, description: own.description, inputSchema: own.inputSchema }).toEqual({ name, description, inputSchema })
  expect(own.execute).not.toBe(bash.execute)
})

test("a call that a lost machine cut answers with what the agent must know, and does not end its turn", async () => {
  const own = environment({ call: async () => { throw new MachineChanged("Your cloud machine was lost.") } }).tool("bash", bash, kernel)
  expect(await own.execute({ command: "ls", summary: "List" }, context)).toEqual({ content: "Your cloud machine was lost.", outcome: "error" })
})
