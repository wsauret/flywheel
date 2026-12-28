import { describe, expect, it } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Scope } from "effect"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import { serveLaneFor } from "../../../../../src/infra/platform/cli-subprocess.js"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { AgentLoopOptions } from "../../../../../src/orchestration/agent-runtime/agent-loop-types.js"
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js"
import { renderSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import type { AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js"
import { executionEnvironmentsFromComposition } from "../../../../../src/orchestration/module-contract/module-execution-environments.js"
import { changeCloudAgentsProject, editCloudAgents, type CloudAgentsProject } from "../../../../../src/orchestration/modules/cloud-agents/config.js"
import { createImageStore } from "../../../../../src/orchestration/modules/cloud-agents/image/image-store.js"
import { createForegroundBashHoldController } from "../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import { checkpointTestPersistences } from "../../../../helpers/checkpoint-store.js"
import { codeModeServices } from "../../../../helpers/code-mode-worker.js"
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { refusingEventWriter } from "../../../../helpers/event-writer-doubles.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { assembledRuntime, providerRuntime } from "../_runtime-assembly-harness.js"
import { makeDeps as makeSubagentDeps } from "../subagent/_fixtures.js"

const checkpointTestPersistence = checkpointTestPersistences()
const temporary = temporaryDirectories()
const codeModeService = codeModeServices()
const PLACE = { account: "123456789012", region: "us-west-2" } as const
const IMAGE = `arn:aws:lambda:${PLACE.region}:${PLACE.account}:microvm-image:flywheel-project`
const WITHDRAWN = 'The "cloud-agents" part of your system prompt no longer applies.'

/** A project that the shipped module serves, and the requests that a runner of it assembles. */
async function servedProject(cleanup: AsyncDisposableStack) {
  const [projectRoot, userDataRoot] = [temporary("cloud-guidance-"), temporary("cloud-guidance-account-")]
  const config = await createRuntimeConfigOwner({ userDataRoot, watch: false })
  cleanup.defer(async () => { await config.dispose() })
  const persistence = checkpointTestPersistence()
  const served = executionEnvironmentsFromComposition(composeFirstPartyModules())!.serve({
    addressName: projectRoot, directories: { ...projectFolders(projectRoot), userDataRoot }, projectionReader: persistence.sessionEventReader, eventWriter: refusingEventWriter(), config, skillPackages: () => [],
    launcher: refusingLauncher, deliverNotification: async () => false,
  })
  cleanup.defer(async () => { await served.dispose() })
  let modules = composeFirstPartyModules()
  const images = createImageStore(userDataRoot, serveLaneFor(process.execPath))
  const conversation: AgentOptions["conversation"] = {
    kind: "durable-tree", sessionId: "session", conversationId: "chat", priorMessages: [{ kind: "user", content: "work" }],
    reserveMessageId: async () => crypto.randomUUID(), append: () => {}, captureCommittedForkMessages: async () => [],
    resolveLeafId: async () => "leaf", committedTree: async () => ({ leafId: null, entriesById: {} }),
  }
  const scope = Effect.runSync(Scope.make())
  cleanup.defer(() => { Effect.runSync(Scope.close(scope, Exit.void)) })
  const foregroundBashHold = createForegroundBashHoldController(() => {})
  cleanup.defer(() => { foregroundBashHold.dispose() })
  const runner = (purpose: AgentOptions["purpose"]) => assembledRuntime("chat", {
    ...persistence, purpose, conversation, treeRootSessionId: "cloud-guidance-root", projectRoot, executionCwd: projectRoot, sessionDir: join(projectRoot, "session"), moduleSelection: () => modules,
    subagentSessions: makeSubagentDeps().subagentSessions,
    runtimeSurfaces: {
      launcher: refusingLauncher, foregroundBashHold, moduleServices: composeModuleServices([["code-mode", codeModeService()]]),
      background: createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })),
      startWorkflow: async () => ({ error: "no launch happens in this test" }), workflowMode: () => "on",
    },
  }, repoDefinitions(), undefined, { providerSessionKey: "cloud-guidance", scope })
  return {
    accountFile: join(userDataRoot, "cloud-agents", `${serveLaneFor(process.execPath)}.json`),
    enable: (on: boolean) => { modules = composeFirstPartyModules(undefined, on ? [] : ["cloud-agents"]) },
    choose: (agents: CloudAgentsProject["agents"]) => changeCloudAgentsProject(config, projectRoot, () => ({ ...PLACE, profile: "work", agents, environment_files: [] })),
    enroll: () => editCloudAgents(config, projectRoot, () => ({
      automatic: { ...PLACE, profile: "work" },
      project: { ...PLACE, profile: "work", agents: "default", environment_files: [] },
    })),
    disableGlobal: () => editCloudAgents(config, undefined, () => ({ automatic: null })),
    build: () => images.update(IMAGE, () => ({ projectRoot, active: { version: "1.0", builtAt: 1, inputs: { setupScript: "", dependencyFiles: "", recipe: "1", commit: "a", head: "a" } } })),
    chat: () => runner({ kind: "interactive-chat" }),
    subagent: () => runner({ kind: "subagent", renderAs: "subagent", parentToolUseId: "call" }),
  }
}

/** The next request of `run` over `history`, which keeps the entries that the request appends. */
async function request(run: AgentLoopOptions, history: ConversationMessage[]) {
  const surface = await run.tools.resolve()
  const runtime = providerRuntime(surface)
  if (typeof run.systemPrompt !== "function") throw new TypeError("expected assembled prompt")
  const prompt = renderSystemPrompt(await run.systemPrompt(runtime.plannedAttempt, runtime.interactionProfile, history))
  const entries = await run.turnReminders?.(history) ?? []
  history.push(...entries)
  return { prompt, tools: surface.definitionsIdentity(), about: entries.map(({ content }) => String(content)).filter((content) => content.includes('prompt-part="cloud-agents"')) }
}

const start = (): ConversationMessage[] => [{ kind: "user", content: "start", origin: "human" }]

describe("cloud agent guidance in a chat's requests", () => {
  it("appears once when the project's agents start to run on cloud machines, is withdrawn when they stop, and leaves the cached prompt and tools as they are", async () => {
    await using cleanup = new AsyncDisposableStack()
    const project = await servedProject(cleanup)
    const history = start()
    const chat = await project.chat()
    const opening = await request(chat, history)
    expect(opening.prompt).toContain("# Subagents")
    expect(opening.prompt).not.toMatch(/# Cloud agents|needs_this_computer/)
    const nextStatements = async () => {
      const { about, ...sent } = await request(chat, history)
      expect(sent).toEqual({ prompt: opening.prompt, tools: opening.tools })
      return about
    }

    // Set up, but no machine can start before the first image is there.
    await project.enroll()
    expect(await nextStatements()).toEqual([])
    await project.build()
    const [stated, ...others] = await nextStatements()
    expect(others).toEqual([])
    for (const form of ["`subagent` tool", "`agent()` in a script", "workflow file", "`tools.bash()`", "`input_files`", "`output_files`"]) expect(stated).toContain(form)
    expect(await nextStatements()).toEqual([])

    await project.disableGlobal()
    expect(await nextStatements()).toEqual([expect.stringContaining(WITHDRAWN)])
    expect(await nextStatements()).toEqual([])
    await project.choose("cloud-machines")
    expect(await nextStatements()).toEqual([expect.stringContaining("# Cloud agents")])
    project.enable(false)
    expect(await nextStatements()).toEqual([expect.stringContaining(WITHDRAWN)])
  })

  it("is in the prompt of a chat that opens while they do, is withdrawn there, and is gone from the next context", async () => {
    await using cleanup = new AsyncDisposableStack()
    const project = await servedProject(cleanup)
    await project.choose("cloud-machines")
    await project.build()
    const history = start()
    const chat = await project.chat()
    const opening = await request(chat, history)
    expect(opening.prompt).toContain("# Cloud agents")
    expect(opening.about).toEqual([])

    await project.choose("this-computer")
    const off = await request(chat, history)
    expect(off.prompt).toBe(opening.prompt)
    expect(off.about).toEqual([expect.stringContaining(WITHDRAWN)])

    history.splice(0, history.length, { kind: "user", origin: "system", content: "Work so far" })
    chat.onContextReset?.()
    const fresh = await request(chat, history)
    expect(fresh.prompt).not.toMatch(/# Cloud agents|needs_this_computer/)
    expect(fresh.about).toEqual([])
  })

  it("is withdrawn from a running subagent when the module turns off, although its tree keeps the modules that it captured", async () => {
    await using cleanup = new AsyncDisposableStack()
    const project = await servedProject(cleanup)
    await project.choose("cloud-machines")
    await project.build()
    const history = start()
    const subagent = await project.subagent()
    const opening = await request(subagent, history)
    expect(opening.prompt).toContain("# Cloud agents")
    project.enable(false)
    const off = await request(subagent, history)
    expect(off.prompt).toBe(opening.prompt)
    expect(off.about).toEqual([expect.stringContaining(WITHDRAWN)])
  })

  it("is absent, and the request still goes out, when a newer release wrote the file that names the images", async () => {
    await using cleanup = new AsyncDisposableStack()
    const project = await servedProject(cleanup)
    await project.choose("cloud-machines")
    await project.build()
    writeFileSync(project.accountFile, JSON.stringify({ version: 2 }))
    expect((await request(await project.chat(), start())).prompt).not.toContain("# Cloud agents")
  })
})
