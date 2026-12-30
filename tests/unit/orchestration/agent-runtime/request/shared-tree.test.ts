import { beforeAll, describe, expect, it, spyOn } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { DebugLog } from "../../../../../src/infra/diagnostics/debug-log.js"
import { detectModelFamily } from "../../../../../src/infra/providers/llm/models/model-family.js"
import type { ProviderStreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import { createForegroundBashHoldController } from "../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js"
import { assembleRuntimeForTurn } from "../../../../../src/orchestration/agent-runtime/runner/runtime-assembly.js"
import { captureForkMessages } from "../../../../../src/orchestration/agent-runtime/loop/turn/agent-loop-history.js"
import { resolveRuntimeConversation } from "../../../../../src/orchestration/agent-runtime/request/runtime-conversation.js"
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { holdSharedTree } from "../../../../../src/orchestration/agent-runtime/request/shared-tree.js"
import { createCapabilityNarrowing, narrowingStatements } from "../../../../../src/orchestration/agent-runtime/request/prompt/capability-narrowing.js"
import { loadBashParser } from "../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js"
import type { AgentOptions, RunnableAgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import type { RuntimeToolInput } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js"
import type { FirstPartyModuleComposition } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { noAccountRequests } from "../../../../helpers/account-requests.js"
import { unusedSessionMessaging } from "../../../../helpers/child-session-control.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { testDirectories, projectFolders } from "../../../../helpers/directories.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { testRuntimeConfigCapture } from "../../../../helpers/request-tool-surface.js"
import { makeContext } from "../tools/_fixtures.js"
import { asModelClient } from "../_model-client.js"
import { SESSION_TITLE_PURPOSE } from "../../../../../src/orchestration/agent-runtime/session-title-generation.js"

const ALL = composeFirstPartyModules()
const PAPERCUTS_OFF = composeFirstPartyModules(undefined, ["papercuts"])
const SUBAGENT: AgentOptions["purpose"] = { kind: "subagent", renderAs: "subagent", parentToolUseId: "call" }
const WORKFLOW_AGENT: AgentOptions["purpose"] = { kind: "workflow-agent", briefScope: { briefId: "implement" }, workflowAttemptId: "attempt" }
/** Every agent and side call below the root of a chat tree, which the tree's one agent host serves. */
const BELOW_ROOT: readonly AgentOptions["purpose"][] = [
  SUBAGENT, WORKFLOW_AGENT, { kind: "chat-side-call" }, SESSION_TITLE_PURPOSE,
  { kind: "learning-review-audit", prompt: { kind: "literal", systemPrompt: "audit" } },
  { kind: "script-model-call", prompt: { kind: "literal", systemPrompt: "answer" } },
  { kind: "chat-learning-review", review: { reviewRunId: "review" } },
]

const modelClient = (model: string) => asModelClient({
  accessProvider: "anthropic_api" as const,
  modelFamily: detectModelFamily(model) ?? "anthropic",
  model,
  contextLimit: 100_000,
  outputLimit: 8_000,
  supportsReasoning: false,
  priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" } as const),
  async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> {
    yield { kind: "done", stopReason: "end_turn" }
  },
})

/** One tree-hosted agent of the chat tree `root`: its session, its durable opening turn, and its provider lifetime,
 *  which `end` closes as the runner does. With `runScope`, the provider lifetime outlives the run, as a session's
 *  pre-start's does, and `endRun` closes the run's scope alone. `shellWriteGuard` reads the configuration's current
 *  value, and `allowPersistentProcesses` is the configuration's value. */
async function treeAgent(root: string, sessionId: string, purpose: AgentOptions["purpose"], moduleSelection: () => FirstPartyModuleComposition, held: { readonly runScope?: Scope.Closeable; readonly shellWriteGuard?: () => boolean; readonly allowPersistentProcesses?: boolean; readonly capabilityAccess?: RunnableAgentOptions["capabilityAccess"]; readonly disabledTypes?: () => readonly string[] } = {}) {
  const appended: ConversationMessage[] = []
  const failing = { next: false }
  // The module selections that admitted this agent's providers.
  const providerModules: FirstPartyModuleComposition[] = []
  const task: ConversationMessage = { kind: "user", content: "task", origin: "system" }
  const scope = await Effect.runPromise(Scope.make())
  // A chat runner always gives its agents a background owner and a foreground hold, which bash requires to run.
  const background = createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }))
  const options: RunnableAgentOptions = {
    model: "test",
    ...testDirectories(process.cwd()),
    purpose,
    agentsMd: "",
    onEvent: () => {},
    awaitModelAccessSettled: async () => {}, captureRuntimeConfig: () => {
      const config = testRuntimeConfigCapture()
      return { ...config, shellWriteGuard: held.shellWriteGuard?.() ?? true, allowPersistentProcesses: held.allowPersistentProcesses ?? false, moduleSections: { ...config.moduleSections, subagents: { disabled_types: held.disabledTypes?.() ?? [] } } }
    },
    captureProviderConnection: async () => { throw new Error("unused in this test") },
    runtimeSurfaces: {
      accountRequests: noAccountRequests, launcher: refusingLauncher,
      background,
      foregroundBashHold: createForegroundBashHoldController(() => {}),
      ...(held.shellWriteGuard ? { enforcedShellWriteGuard: async () => held.shellWriteGuard?.() ?? true } : {}),
      sessions: { ...unusedSessionMessaging(), identity: async () => ({ sessionId, conversationId: sessionId, kind: "subagent", rootSessionId: root }) },
    },
    moduleSelection,
    ...(held.capabilityAccess === undefined ? {} : { capabilityAccess: held.capabilityAccess }),
    conversation: {
      kind: "durable-tree", sessionId, conversationId: sessionId, priorMessages: [task],
      reserveMessageId: async () => crypto.randomUUID(), captureCommittedForkMessages: async () => [], resolveLeafId: async () => null,
      append: async (message) => {
        if (failing.next) { failing.next = false; throw new Error("append failed") }
        appended.push(message)
      },
      committedTree: async () => ({ leafId: null, entriesById: {} }),
    },
    lifecycle: { kind: "one-shot" },
  }
  const signal = new AbortController().signal
  const assembled = await assembleRuntimeForTurn({
    options,
    definitions: repoDefinitions(),
    conversation: resolveRuntimeConversation(options.conversation, { providerSessionKey: sessionId, artifactScopeId: sessionId, retrievalSessionId: sessionId }),
    signal,
    disposalSignal: signal,
    instruction: null,
    currentTurn: undefined,
    personas: new Map(),
    captureModelRuntime: async () => ({ generation: {}, createLLMClient: async (model, modules) => { if (modules) providerModules.push(modules); return modelClient(model) } }),
    createRunner: () => { throw new Error("unused in this test") },
    providerSessionLifetime: { providerSessionKey: sessionId, scope },
    ...(held.runScope === undefined ? {} : { runScope: held.runScope }),
  })
  const surface = await assembled.tools.resolve()
  const runtime = surface.providerRuntime
  if (!runtime) throw new Error("expected provider runtime")
  await surface.prepareStablePrompt(() => stableSystemPrompt(""), runtime.interactionProfile)
  const definitions = JSON.stringify(surface.prepareAttempt(runtime.plannedAttempt).tools)
  const call = async (name: string, input: RuntimeToolInput = {}) => {
    const tool = surface.tools.get(name)
    if (!tool) throw new Error(`expected the advertised tool ${name}`)
    return (await tool.execute(input, makeContext())).content
  }
  // Whether the shell's execution policy refuses a write outside the project now.
  const refusesOutsideWrite = async () => {
    const bash = surface.tools.get("bash")
    if (!bash?.executionPolicy) throw new Error("expected the shell's execution policy")
    const context = makeContext({ executionCwd: "/proj", ...projectFolders("/proj"), scratchDir: "/proj/.flywheel/scratch" })
    return await bash.executionPolicy({ command: "cat > /elsewhere/probe.ts <<'EOF'\nx\nEOF" }, context) !== undefined
  }
  const advertised = [...surface.tools.keys()]
  // The opening turn's notice names the shorter list: the tools the agent may call, or those it may not.
  const notice = appended.map((message) => typeof message.content === "string" ? message.content : "").join("\n")
  const allowed = /You may call these tools: (.*)\. A call to any other tool is refused\./u.exec(notice)?.[1]?.split(", ")
  const refused = /These listed tools do not work for you: (.*)\. Do not call them/u.exec(notice)?.[1]?.split(", ") ?? []
  const callable = allowed ?? advertised.filter((name) => !refused.includes(name))
  return {
    definitions, advertised, call, callable, providerModules, appended, refusesOutsideWrite,
    opening: assembled.seed.kind === "resume" ? assembled.seed.priorMessages : [],
    /** The narrowing statements that the agent's next request appends after `history`: the request is planned
     *  first, as the loop plans each request before it appends its reminders. */
    narrowing: async (history: readonly ConversationMessage[], afterPlan?: () => void) => {
      await assembled.tools.resolve()
      afterPlan?.()
      return (await assembled.turnReminders?.(history) ?? [])
        .flatMap((message) => typeof message.content === "string" && message.content.includes('mode="capabilities"') ? [message] : [])
    },
    /** Appends `message` to the agent's history, as the loop appends a request's reminders. */
    commit: async (message: ConversationMessage) => { await assembled.persistence.history.append(message) },
    /** Makes the next append of the agent's history reject. */
    failNextAppend: () => { failing.next = true },
    agentCheck: surface.capabilities, availability: surface.kernel.definitionAvailability,
    end: async () => { await Effect.runPromise(Scope.close(scope, Exit.void)); await background.close() },
    endRun: () => held.runScope === undefined ? Promise.resolve() : Effect.runPromise(Scope.close(held.runScope, Exit.void)),
  }
}

const REFUSAL = "The papercut_log tool is unavailable to this agent now: papercuts is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml. Do not call papercut_log again."

beforeAll(async () => {
  await loadBashParser()
})

describe("the module capture of a chat tree's shared host", () => {
  it("is released when the host and every runner of the tree end, and the next agent of the tree captures again", async () => {
    let live = ALL
    const agent = await treeAgent("root-released", "agent-1", SUBAGENT, () => live)
    // The host holds the tree as each other holder does (`SharedTree.hold`).
    const { release: releaseHost } = holdSharedTree("root-released", () => { throw new Error("the tree is held") })
    await agent.end()
    live = PAPERCUTS_OFF
    const whileHostLives = await treeAgent("root-released", "agent-2", SUBAGENT, () => live)
    expect(whileHostLives.advertised).toContain("papercut_log")
    await whileHostLives.end()
    releaseHost()

    const next = await treeAgent("root-released", "agent-3", SUBAGENT, () => live)
    expect(next.advertised).not.toContain("papercut_log")
    await next.end()
  })

  it("is released by a run whose provider lifetime outlives it, such as a session's pre-start, when the run ends", async () => {
    let live = ALL
    const prestart = await treeAgent("root-run-scope", "agent-1", SUBAGENT, () => live, { runScope: Scope.makeUnsafe("sequential") })
    await prestart.endRun()
    live = PAPERCUTS_OFF
    const next = await treeAgent("root-run-scope", "agent-2", SUBAGENT, () => live)
    expect(next.advertised).not.toContain("papercut_log")
    await next.end()
    await prestart.end()
  })

  it("gives an agent that starts after persistent processes turned off the tree's shell bytes, and refuses persistence at execution", async () => {
    const first = await treeAgent("root-persistence", "agent-1", SUBAGENT, () => ALL, { allowPersistentProcesses: true })
    const second = await treeAgent("root-persistence", "agent-2", SUBAGENT, () => ALL, { allowPersistentProcesses: false })

    expect(first.definitions).toContain("persist_after_exit")
    expect(second.definitions).toBe(first.definitions)
    expect(await second.call("bash", { command: "server", background: true, persist_after_exit: true })).toBe("The persist_after_exit input of bash is unavailable to this agent now. Do not send it again.")
    await first.end()
    await second.end()
    const next = await treeAgent("root-persistence", "agent-3", SUBAGENT, () => ALL, { allowPersistentProcesses: false })
    expect(next.definitions).not.toContain("persist_after_exit")
    await next.end()
  })

  it("keeps the tree's shell bytes after the shell write guard changes, and enforces the current guard in every agent of the tree", async () => {
    // Only the shell's description states the write roots.
    const writeRoots = "Keep writes inside the project"
    let guard = true
    const first = await treeAgent("root-write-guard", "agent-1", SUBAGENT, () => ALL, { shellWriteGuard: () => guard })
    guard = false
    const second = await treeAgent("root-write-guard", "agent-2", SUBAGENT, () => ALL, { shellWriteGuard: () => guard })

    expect(second.definitions).toBe(first.definitions)
    expect(second.definitions).toContain(writeRoots)
    expect([await first.refusesOutsideWrite(), await second.refusesOutsideWrite()]).toEqual([false, false])
    await first.end()
    await second.end()
    const next = await treeAgent("root-write-guard", "agent-3", SUBAGENT, () => ALL, { shellWriteGuard: () => guard })
    expect(next.definitions).not.toContain(writeRoots)
    guard = true
    expect(await next.refusesOutsideWrite()).toBe(true)
    await next.end()
  })

  // ARCH-CONTEXT-038: the tree's attendance and the agent's place fix once which tools take their short form, so every
  // agent and side call below the root sends the same tool bytes. Below the root of an attended tree, subagent and
  // message_session are short too.
  it("gives every agent and side call below the root the short forms that the tree's attendance fixes", async () => {
    const shortForms = (definitions: string) => {
      const tools: { name: string; description: string; input_schema: object }[] = JSON.parse(definitions)
      return tools.filter((tool) => tool.description.endsWith("Call with {} to read its full contract first."))
        .map((tool) => { expect(Object.keys(tool.input_schema)).toEqual(["type", "properties", "additionalProperties"]); return tool.name })
        .toSorted()
    }
    const unattended = { available: () => true, admit: async () => { throw new Error("unused in this test") }, unattended: true as const }
    for (const [root, capabilityAccess, expected] of [
      ["root-attended-forms", undefined, ["computer", "definition_overrides", "generate_image", "memory", "message_session", "optimize", "skill_manage", "subagent", "web"]],
      ["root-unattended-forms", unattended, ["computer", "definition_overrides", "generate_image", "list", "memory", "message_session", "optimize", "search", "skill_manage", "subagent", "web"]],
    ] as const) {
      const agents = await Promise.all(BELOW_ROOT.map((purpose, index) =>
        treeAgent(root, `agent-${index}`, purpose, () => ALL, capabilityAccess ? { capabilityAccess } : {})))
      try {
        expect(shortForms(agents[0]!.definitions)).toEqual([...expected])
        for (const agent of agents) expect(agent.definitions).toBe(agents[0]!.definitions)
      } finally {
        for (const agent of agents) await agent.end()
      }
    }
  })

  // ARCH-CONTEXT-049: only the root chat asks the person and recalls recorded history (PI-AGENT-145), so the tools that
  // every other agent and side call of the tree shares leave ask_user and recall out, and no opening turn names them.
  it("gives every agent and side call of a tree the same tools, without the root-only ask_user and recall", async () => {
    const agents = await Promise.all(BELOW_ROOT.map((purpose, index) => treeAgent("root-root-only", `agent-${index}`, purpose, () => ALL)))
    try {
      expect(agents[0]!.advertised).not.toContain("ask_user")
      expect(agents[0]!.advertised).not.toContain("recall")
      for (const agent of agents) {
        expect(agent.definitions).toBe(agents[0]!.definitions)
        const opening = agent.appended.map((message) => typeof message.content === "string" ? message.content : "").join("\n")
        expect(opening).not.toContain("ask_user")
        expect(opening).not.toMatch(/\brecall\b/)
      }
    } finally {
      for (const agent of agents) await agent.end()
    }
  })

  it("gives a workflow agent whose admission lacks a module the tree's tools, and refuses that module's tools from its first turn", async () => {
    const chatSubagent = await treeAgent("root-workflow", "agent-1", SUBAGENT, () => ALL)
    const workflowAgent = await treeAgent("root-workflow", "agent-2", WORKFLOW_AGENT, () => PAPERCUTS_OFF)

    expect(workflowAgent.advertised).toEqual(chatSubagent.advertised)
    expect(await workflowAgent.call("papercut_log")).toBe(REFUSAL)
    expect(chatSubagent.callable).toContain("papercut_log")
    expect(workflowAgent.callable).not.toContain("papercut_log")
    await chatSubagent.end()
    await workflowAgent.end()
  })
})

describe("the narrowing statement of a tree-hosted agent", () => {
  const PAPERCUTS_AND_LEARNING_OFF = composeFirstPartyModules(undefined, ["papercuts", "learning"])
  const PAPERCUTS_STATEMENT = "Turned off for you while this chat tree runs: Papercuts. Text about them in your tools, instructions, and earlier turns no longer applies, and their calls are refused."
  const text = (message: ConversationMessage | undefined) => typeof message?.content === "string" ? message.content : ""
  const narrowedRecords = (record: { mock: { calls: Parameters<typeof DebugLog.record>[] } }) => record.mock.calls
    .filter(([input]) => input.type === "agent.capabilities.narrowed")
    .map(([input]) => input.payload)

  it("keeps shared tool bytes but refuses a disabled module and states the restriction once", async () => {
    const record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const first = await treeAgent("root-narrowed-first", "agent-1", SUBAGENT, () => ALL)
    const second = await treeAgent("root-narrowed-first", "agent-2", SUBAGENT, () => PAPERCUTS_OFF)
    try {
      expect(first.callable).toContain("papercut_log")
      expect(second.definitions).toBe(first.definitions)
      expect(await second.call("papercut_log")).toBe(REFUSAL)
      expect(second.callable).not.toContain("papercut_log")
      // Shared text reads the tree's availability; the agent check reads the agent's own selection.
      expect(second.availability.tree).toBe(first.availability.tree)
      expect(second.availability.live).not.toBe(first.availability.live)
      expect(first.agentCheck("papercut_log")).toBe(true)
      expect(second.agentCheck("papercut_log")).toBe(false)
      // The capture fixes advertised tools only: the live selection admits providers.
      expect(second.providerModules).toEqual([PAPERCUTS_OFF])

      const [notice] = second.appended
      expect(second.appended).toHaveLength(1)
      expect(text(notice)).toContain(`<system-reminder mode="capabilities" state="narrowed" modules="papercuts">\n${PAPERCUTS_STATEMENT}\n</system-reminder>`)
      expect(text(notice)).toContain("These listed tools do not work for you")
      expect(await second.narrowing(second.opening)).toEqual([])
      expect(narrowedRecords(record)).toEqual([{ via: "tool-notice", moduleIds: ["papercuts"], types: [], count: 1 }])
      // An agent that its tree's capture does not narrow is told nothing of it.
      expect(first.appended.map(text).join("\n")).not.toContain('mode="capabilities"')
      expect(await first.narrowing(first.opening)).toEqual([])
    } finally {
      record.mockRestore()
      await first.end()
      await second.end()
    }
  })

  it("states a later narrowing once before the next request, naming every module turned off", async () => {
    const record = spyOn(DebugLog, "record").mockImplementation(() => {})
    let live = ALL
    const agent = await treeAgent("root-narrowed-later", "agent-1", SUBAGENT, () => live)
    try {
      const history = [...agent.opening]
      // A switch after the request's plan reaches the next request: this one's statement agrees with its refusals.
      expect(await agent.narrowing(history, () => { live = PAPERCUTS_OFF })).toEqual([])
      const [statement, ...extra] = await agent.narrowing(history)
      expect(extra).toEqual([])
      expect(statement).toEqual({ kind: "user", origin: "system", framing: "tool-notice", content: `<system-reminder mode="capabilities" state="narrowed" modules="papercuts">\n${PAPERCUTS_STATEMENT}\n</system-reminder>` })
      if (!statement) throw new Error("expected a statement")
      // The statement names this agent's own grants, so a fork does not copy it.
      expect((await captureForkMessages([...history, statement])).map(text)).toEqual(["task"])
      // Building a request's statement records nothing, as a pre-start's draft does; a rejected append records
      // nothing; the append that lands records once.
      expect(narrowedRecords(record)).toEqual([])
      agent.failNextAppend()
      await expect(agent.commit(statement)).rejects.toThrow("append failed")
      expect(narrowedRecords(record)).toEqual([])
      await agent.commit(statement)
      expect(narrowedRecords(record)).toEqual([{ via: "statement", moduleIds: ["papercuts"], types: [], count: 1 }])
      history.push(statement)
      // An unchanged request states nothing again.
      expect(await agent.narrowing(history)).toEqual([])

      live = PAPERCUTS_AND_LEARNING_OFF
      const [wider] = await agent.narrowing(history)
      expect(text(wider)).toMatch(/modules="(learning,papercuts|papercuts,learning)"/)
      expect(text(wider)).toContain("Papercuts")
      expect(text(wider)).toContain("Learning")
      if (!wider) throw new Error("expected a wider statement")
      await agent.commit(wider)
      history.push(wider)
      expect(narrowedRecords(record)).toMatchObject([{ count: 1 }, { count: 2 }])

      // Every module turned back on: one correction, which names what is on again, and then nothing.
      live = ALL
      const [correction, ...more] = await agent.narrowing(history)
      expect(more).toEqual([])
      expect(text(correction)).toContain('modules="">')
      expect(text(correction)).toMatch(/On again for you: (Learning, Papercuts|Papercuts, Learning)\./)
      expect(text(correction)).not.toContain("Turned off for you")
      if (correction) history.push(correction)
      expect(await agent.narrowing(history)).toEqual([])
    } finally {
      record.mockRestore()
      await agent.end()
    }
  })

  it("keeps the tree's shared text after an agent type turns off, refuses the type for the agent, and tells it once", async () => {
    const record = spyOn(DebugLog, "record").mockImplementation(() => {})
    let off: readonly string[] = []
    const first = await treeAgent("root-narrowed-type", "agent-1", SUBAGENT, () => ALL, { disabledTypes: () => off })
    off = ["advisor"]
    const second = await treeAgent("root-narrowed-type", "agent-2", SUBAGENT, () => ALL, { disabledTypes: () => off })
    try {
      // The tree's capture keeps the type on for shared text: the same tool bytes and the same tree availability.
      expect(second.definitions).toBe(first.definitions)
      expect(second.availability.tree).toBe(first.availability.tree)
      expect(second.availability.tree.personas.get("advisor")?.available).toBe(true)
      // The agent's own configuration turns it off, which dispatch reads.
      expect(second.availability.live.personas.get("advisor")?.reason).toBe("agent type advisor is turned off. Remove it from subagents.disabled_types in flywheel.toml to turn it on")
      expect(second.agentCheck("persona:advisor")).toBe(false)
      expect(first.agentCheck("persona:advisor")).toBe(true)

      // The opening notice states the type once, and no request repeats it.
      const history = [...second.opening]
      expect(text(second.appended[0])).toContain('<system-reminder mode="capabilities" state="narrowed" modules="" types="advisor">\nAgent types turned off for you while this chat tree runs: advisor. Text about them in your tools, instructions, and earlier turns no longer applies, and their dispatch is refused.\n</system-reminder>')
      expect(narrowedRecords(record)).toEqual([{ via: "tool-notice", moduleIds: [], types: ["advisor"], count: 1 }])
      expect(await second.narrowing(history)).toEqual([])
      expect(first.appended.map(text).join("\n")).not.toContain('mode="capabilities"')

      off = []
      const [correction] = await second.narrowing(history)
      expect(text(correction)).toBe('<system-reminder mode="capabilities" state="narrowed" modules="">\nAgent types on again for you: advisor. Text about them applies again, and their dispatch runs.\n</system-reminder>')
    } finally {
      record.mockRestore()
      await first.end()
      await second.end()
    }
  })

  it("reads back an agent type whose name holds a comma or a quote as the type it stated, so it states it once", () => {
    const narrowing = createCapabilityNarrowing(() => ALL)
    const off = { moduleIds: [], types: ['say "hi"', "triage,ops"] }
    const history = [...narrowingStatements(narrowing.due([], off))]
    expect(text(history[0])).toContain('types="say%20%22hi%22,triage%2Cops"')
    expect(narrowing.due(history, off)).toBeUndefined()
  })

  it("names only what execution refuses: a policy that denies Bash, whose tool needs no capability, turns nothing off", async () => {
    const denyBash = { available: (capability: string) => capability !== "bash", admit: async () => { throw new Error("unused in this test") } }
    const agent = await treeAgent("root-narrowed-policy", "agent-1", SUBAGENT, () => ALL, { capabilityAccess: denyBash })
    try {
      expect(agent.callable).toContain("bash")
      expect(agent.appended.map(text).join("\n")).not.toContain('mode="capabilities"')
      expect(await agent.narrowing(agent.opening)).toEqual([])
    } finally {
      await agent.end()
    }
  })

  it("states Background commands turned off, whose part of the shell the tree's bash advertises, and its refusal names the module", async () => {
    const first = await treeAgent("root-narrowed-background", "agent-1", SUBAGENT, () => ALL)
    const second = await treeAgent("root-narrowed-background", "agent-2", SUBAGENT, () => composeFirstPartyModules(undefined, ["background-commands"]))
    try {
      expect(second.definitions).toBe(first.definitions)
      expect(text(second.appended[0])).toContain('<system-reminder mode="capabilities" state="narrowed" modules="background-commands">\nTurned off for you while this chat tree runs: Background commands.')
      expect(await second.call("bash", { command: "server", background: true })).toBe("The background input of bash is unavailable to this agent now: background-commands is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml. Do not send it again.")
    } finally {
      await first.end()
      await second.end()
    }
  })

  it("keeps a statement on resume but repeats it after a fork even if the task quotes it", async () => {
    const first = await treeAgent("root-narrowed-history", "agent-1", SUBAGENT, () => ALL)
    const second = await treeAgent("root-narrowed-history", "agent-2", SUBAGENT, () => PAPERCUTS_OFF)
    try {
      const quoted: ConversationMessage = { kind: "user", origin: "system", content: 'Review the line <system-reminder mode="capabilities" state="narrowed" modules="papercuts"> in the narrowing code.' }
      const resumed = [...second.opening, quoted, { kind: "assistant", content: [{ type: "text", text: "working" }] } satisfies ConversationMessage]
      expect(await second.narrowing(resumed)).toEqual([])
      // A fork copies no `tool-notice` framing, so it no longer holds the statement that the notice carried.
      const forked = resumed.filter((message) => message.kind !== "user" || message.framing !== "tool-notice")
      expect((await second.narrowing(forked)).map(text)).toEqual([`<system-reminder mode="capabilities" state="narrowed" modules="papercuts">\n${PAPERCUTS_STATEMENT}\n</system-reminder>`])
    } finally {
      await first.end()
      await second.end()
    }
  })
})

describe("the login of a chat tree's shared host", () => {
  it("is the login of the newest live host that holds the tree, and no login once no host holds it", () => {
    const { tree, release } = holdSharedTree("root-login", () => ({ modules: ALL, shellWriteGuard: true, allowPersistentProcesses: false, disabledTypes: [], promptSectionsOff: [] }))
    const endFirst = tree.hold("login-1")
    const endSecond = tree.hold("login-2")
    expect(tree.login).toBe("login-2")
    endSecond()
    expect(tree.login).toBe("login-1")
    endFirst()
    expect(tree.login).toBeUndefined()
    release()
  })
})
