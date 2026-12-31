import { afterEach, describe, it, expect, mock } from "bun:test"
import { createRoot, createSignal } from "solid-js"

import { commandsToOptions } from "../../../src/tui/commands/command-catalog.js"
import { buildCommandCatalog, publishedCommands } from "../../helpers/command-catalog.js"
import { buildCommandDefinitions } from "../../../src/tui/commands/command-definitions.js"
import { createCommandDispatch } from "../../../src/tui/commands/command-dispatch.js"
import { projectShellPrompt, useCommands } from "../../../src/tui/hooks/composer/use-commands.js"
import { bashTui } from "../../../src/tui/modules/bash/index.js"
import { mountPrompt } from "./components/composer/prompt-area-fixture.js"
import type { ComposerHandle } from "../../../src/tui/components/composer/composer-types.js"
import type { BuiltInCommandDescriptor, OffCommandDescriptor, RuntimeCommandInvocation } from "../../../src/protocol/commands/command-catalog-protocol-types.js"
import type { ChatInput } from "../../../src/infra/substrate/events/chat-input.js"
import { createSessionCreator, type SessionCreator } from "../../../src/tui/hooks/sessions/create-session-creator.js"
import { createDraftCache } from "../../../src/tui/components/composer/create-draft-cache.js"
import type { ForegroundTarget } from "../../../src/tui/terminal/terminal-places.js"
import { createTabState } from "../../../src/tui/hooks/create-tabs.js"
import type { ShellServices, ShellSignals } from "../../../src/tui/hooks/state/shell-state.js"
import type { FrontendMutation, MutationResult } from "../../../src/protocol/runtime/app-service-types.js"
import { testCommandContext } from "../../helpers/command-context.js"
import { recordedDispatch, runtimeDispatch } from "../../helpers/runtime-dispatch.js"
import { chat, frontMoves, onePlace, PROJECT, terminalTabs } from "../../helpers/terminal-places.js"

const BG_COMMAND = { id: "bg", title: "Agents and commands", description: "See agents and commands", aliases: ["tasks"], opens: "background" } as const
const FORK_COMMAND = { id: "fork", title: "Fork session", description: "Copy this session into a new one", aliases: [] } as const
const REFLECT_COMMAND = { id: "learn", title: "Learn", description: "Run review", aliases: [] } as const
interface HarnessOverrides {
  showToast?: ShellServices["showToast"]
  signals?: Partial<Pick<ShellSignals, "foregroundId" | "foregroundTarget" | "sessionInputMode" | "commandCatalogRevision">>
  startChat?: SessionCreator["startChat"]
  /** Answers the runtime command invocations that built-in commands dispatch. */
  invoke?: (command: RuntimeCommandInvocation) => Promise<MutationResult<RuntimeCommandInvocation>>
  builtInCommands?: () => readonly BuiltInCommandDescriptor[]
  offCommands?: () => readonly OffCommandDescriptor[]
}

/** Builds the production pair: a command dispatch (routing) with the built-in
 *  executions registered by useCommands (binding). `deps` carries the mocks
 *  the expectations read, and `runtimeMutations` records the runtime mutations. */
function createHarness(overrides: HarnessOverrides = {}) {
  const signals = {
    foregroundId: (): string | undefined => "chat-abc",
    foregroundTarget: (): ForegroundTarget | undefined => ({ kind: "session", sessionId: "chat-abc" }),
    sessionInputMode: () => ({ kind: "chat" as const }),
    commandCatalogRevision: () => 1,
    ...overrides.signals,
  }
  const runtimeMutations = mock((_command: FrontendMutation) => {})
  const dispatch = recordedDispatch(runtimeMutations, runtimeDispatch(overrides.invoke ? { "command.invoke": overrides.invoke } : {}))
  const context = testCommandContext({
    signals,
    appService: { dispatch },
    showToast: overrides.showToast ?? mock(() => {}),
  })
  const deps = {
    ...context,
    openSettingsDestination: mock(async () => {}),
    signals,
    sendMessage: mock(async (_sessionId: string, _input: ChatInput) => {}),
    startChat: overrides.startChat ?? mock(async () => ({ kind: "foregrounded" as const, sessionId: "new-chat" })),
    providerSetup: () => "usable" as const,
    openSubscriptionSpendReview: () => false,
  }
  const definitions = () => buildCommandDefinitions(() => "ctrl+x", overrides.builtInCommands?.() ?? publishedCommands())
  const commandDispatch = createCommandDispatch({
    definitions,
    context,
    showToast: context.showToast,
    offCommands: overrides.offCommands ?? (() => []),
    catalog: { known: () => true, arrived: Promise.resolve() },
  })
  const commands = useCommands({ ...deps, dispatch: commandDispatch })
  return {
    deps,
    runtimeMutations,
    handleComposerSubmit: commands.handleComposerSubmit,
    dispatchableNames: commandDispatch.dispatchableNames,
    completableNames: commandDispatch.completableNames,
  }
}

const disposers: Array<() => void> = []
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })

function createLandingHarness(id?: string) {
  return createRoot((dispose) => {
    disposers.push(dispose)
    const request = Promise.withResolvers<{ ok: true; sessionId: string } | { ok: false; error: string }>()
    const entered = Promise.withResolvers<void>()
    const { places, place } = onePlace(id ? chat(id) : undefined)
    const { target: foregroundTarget, setTarget: setForegroundTarget } = place
    const signals = {
      foregroundTarget,
      setForegroundTarget,
      foregroundId: () => { const target = foregroundTarget(); return target?.kind === "session" ? target.sessionId : undefined },
      setForegroundId: (sessionId: string | undefined) => setForegroundTarget(sessionId ? chat(sessionId) : undefined),
      catalogReady: () => true,
      sessionInputMode: () => null,
      sessionState: () => null,
      sessionShortTitle: () => "",
      statusView: () => undefined,
      chatMark: () => undefined,
      outputView: () => undefined,
      pendingDiscards: (): ReadonlySet<string> => new Set(),
    }
    const draftCache = createDraftCache()
    let adoptDraft = draftCache.adopt
    const mount = (handle: ComposerHandle) => { adoptDraft = handle.adoptDraft }
    const tabs = createTabState({ signals, sessions: () => [], place })
    const dispatch = mock((_command: Extract<FrontendMutation, { type: "chat.open" }>) => { entered.resolve(); return request.promise })
    let settlement: ReturnType<SessionCreator["startChat"]> | undefined
    const showToast = mock((_toast: { message: string; variant: string }) => {})
    const h = createHarness({ signals, showToast, startChat: (input) => { settlement = creator.startChat(input); return settlement } })
    const creator = createSessionCreator({
      signals, project: PROJECT, front: frontMoves(places), appService: { dispatch }, ...tabs, tabs: () => terminalTabs(tabs.tabs()), draftCache, adoptDraft: (key, sessionId) => adoptDraft(key, sessionId),
      seedSessionCatalogRow: () => {}, startKnownEmptyTranscript: () => {},
      showToast,
    })
    return { ...h, showToast, creator, signals, draftCache, mount, tabs, dispatch, request, entered: entered.promise, settled: () => settlement! }
  })
}

describe("Chat as Default Landing — /new command", () => {
  it("/new opens the catalog's new-chat surface", () => {
    const { deps, handleComposerSubmit } = createHarness()

    handleComposerSubmit("/new")

    expect(deps.openSurface).toHaveBeenCalledWith("new-chat", {})
  })

  it.each(["/clear", "/reset"])("%s routes to the teaching fresh-tab path, not /new", (token) => {
    const { deps, handleComposerSubmit } = createHarness()

    handleComposerSubmit(token)

    expect(deps.openSurface).toHaveBeenCalledWith("clear", {})
  })

  it.each(["/exit", "/quit"])("%s exits the client without closing its shared foreground session", (command) => {
    const { deps, runtimeMutations, handleComposerSubmit } = createHarness()

    handleComposerSubmit(command)

    expect(deps.openSurface).toHaveBeenCalledWith("exit", {})
    expect(runtimeMutations).not.toHaveBeenCalled()
  })
})

describe("no-session commands", () => {
  it("addresses the foreground chat only and leaves an uncertain result for a person to check", async () => {
    const h = createLandingHarness("here")
    const dispatch = recordedDispatch(h.runtimeMutations, runtimeDispatch({ "bash.run": () => { throw new Error("connection lost") } }))
    const deps = {
      signals: {
        ...h.signals, projectRoot: () => "/project", sessionExecutionCwd: () => "/project/worktree",
        sessionInputMode: () => ({ kind: "chat" } as const), projectShell: () => "Bash" as const, runtimeHealth: () => ({ kind: "healthy" } as const),
      },
      services: { appService: { dispatch, query: async () => { throw new Error("Unexpected read") } }, showToast: h.showToast },
      startChat: h.deps.startChat, runShell: () => bashTui.runShell, drafts: h.draftCache,
    }
    expect(projectShellPrompt({ ...deps, runShell: () => undefined })).not.toHaveProperty("run")
    expect(projectShellPrompt({ ...deps, signals: { ...deps.signals, projectShell: () => undefined } })).not.toHaveProperty("run")
    expect(projectShellPrompt({ ...deps, signals: { ...deps.signals, sessionInputMode: () => ({ kind: "message" }) } })).not.toHaveProperty("run")
    const target = projectShellPrompt(deps)
    if ("problem" in target) throw new Error(target.problem)
    expect(target.projectRoot).toBe("/project")
    expect(target.agentCwd).toBe("/project/worktree")
    expect(await target.run("pwd")).toBeUndefined()
    expect(h.runtimeMutations.mock.calls).toEqual([[{ type: "bash.run", sessionId: "here", command: "pwd" }]])
    expect(h.showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Check the transcript") }))
    expect(h.deps.sendMessage).not.toHaveBeenCalled()
    expect(h.dispatch).not.toHaveBeenCalled()
  })

  it.each([true, false])("opens an empty chat before running only the visible project command (opened: %s)", async opened => {
    const h = createLandingHarness()
    const appService = { dispatch: recordedDispatch(h.runtimeMutations, runtimeDispatch({ "bash.run": () => ({ ok: true }) })), query: async () => { throw new Error("Unexpected read") } }
    const result = await mountPrompt({
      draftCache: h.draftCache, ref: h.mount,
      foregroundId: () => { const target = h.signals.foregroundTarget(); return target?.kind === "pending" ? target.key : target?.sessionId },
      projectShell: () => projectShellPrompt({
        signals: {
          ...h.signals, projectRoot: () => "/project", sessionExecutionCwd: () => null,
          sessionInputMode: () => ({ kind: "chat" }), projectShell: () => "Bash", runtimeHealth: () => ({ kind: "healthy" }),
        },
        services: { appService, showToast: h.showToast }, startChat: h.deps.startChat, runShell: () => bashTui.runShell, drafts: h.draftCache,
      }),
      onSubmit: h.handleComposerSubmit,
    })
    try {
      await result.flush()
      await result.mockInput.pasteBracketedText("! pwd")
      result.mockInput.pressEnter()
      expect(h.dispatch.mock.calls).toEqual([[{ type: "chat.open" }]])
      expect(h.runtimeMutations).not.toHaveBeenCalled()
      h.request.resolve(opened ? { ok: true, sessionId: "created" } : { ok: false, error: "cannot open" })
      await result.flush()
      expect(h.deps.sendMessage).not.toHaveBeenCalled()
      if (opened) {
        expect(h.runtimeMutations.mock.calls).toEqual([[{ type: "bash.run", sessionId: "created", command: "pwd" }]])
        expect(result.captureCharFrame()).not.toContain("! pwd")
      } else {
        expect(h.runtimeMutations).not.toHaveBeenCalled()
        expect(result.captureCharFrame()).toContain("! pwd")
      }
    } finally { result.renderer.destroy() }
  })

  it("opens status without a foreground session", () => {
    const { deps, handleComposerSubmit } = createHarness({ signals: { foregroundId: () => undefined, foregroundTarget: () => undefined, sessionInputMode: () => null } })

    handleComposerSubmit("/status")

    expect(deps.openSurface).toHaveBeenCalledWith("status", {})
    expect(deps.showToast).not.toHaveBeenCalled()
  })
})

describe("Published command surfaces", () => {
  it("/model opens Models and /effort opens Effort of the transcript in view", () => {
    const { deps, handleComposerSubmit } = createHarness()

    handleComposerSubmit("/model")
    handleComposerSubmit("/effort")

    expect(deps.openSurface).toHaveBeenNthCalledWith(1, "models", {})
    expect(deps.openSurface).toHaveBeenNthCalledWith(2, "models", { target: { kind: "transcript-in-view" } })
  })

  it("/find passes its query to the surface", () => {
    const { deps, handleComposerSubmit } = createHarness()
    handleComposerSubmit("/find some words")
    expect(deps.openSurface).toHaveBeenCalledWith("find", { argument: "some words" })
  })

  it("/font passes the original argument to the font surface", () => {
    const { deps, handleComposerSubmit } = createHarness()
    handleComposerSubmit("/font DisMiss")
    expect(deps.openSurface).toHaveBeenCalledWith("font", { argument: "DisMiss" })
  })

  it("/help opens Commands, /shortcuts Keyboard shortcuts, and /settings Settings", () => {
    const { deps, handleComposerSubmit } = createHarness()

    handleComposerSubmit("/help")
    handleComposerSubmit("/shortcuts")
    handleComposerSubmit("/settings")

    expect(deps.openSurface).toHaveBeenNthCalledWith(1, "commands", {})
    expect(deps.openSurface).toHaveBeenNthCalledWith(2, "keyboard-shortcuts", {})
    expect(deps.openSurface).toHaveBeenNthCalledWith(3, "settings", {})
  })

  it("/compact runs in the runtime and shows its warning when no chat history is available", async () => {
    const showToast = mock(() => {})
    const dispatch = mock(async () => ({ kind: "warning" as const, message: "No active context to compact yet" }))
    const { handleComposerSubmit } = createHarness({ showToast, invoke: dispatch })

    const result = handleComposerSubmit("/compact")
    expect(typeof result === "boolean" ? result : await result.accepted).toBe(true)

    expect(dispatch).toHaveBeenCalledWith({ type: "command.invoke", id: "compact", revision: 1, sessionId: "chat-abc" })
    expect(showToast).toHaveBeenCalledWith({ message: "No active context to compact yet", variant: "warning" })
  })
})

describe("a command only a turned-off module provides", () => {
  it("answers the shared refusal that names the module, never Unknown command, by id or alias", async () => {
    const showToast = mock((_toast: { message: string; variant: string }) => {})
    const harness = createHarness({ showToast, builtInCommands: () => [FORK_COMMAND], offCommands: () => [
      { id: "bg", aliases: ["tasks"], modules: ["Background commands", "Subagents", "Workflows"] },
      { id: "mcp", aliases: [], modules: ["MCP servers"] },
    ] })

    expect(harness.completableNames()).not.toContain("bg")
    expect(harness.dispatchableNames()).toEqual(expect.arrayContaining(["bg", "tasks", "mcp"]))
    for (const text of ["/tasks", "/MCP"]) {
      const result = harness.handleComposerSubmit(text)
      expect(typeof result === "boolean" ? result : await result.accepted).toBe(false)
    }

    expect(harness.runtimeMutations).not.toHaveBeenCalled()
    expect(showToast.mock.calls).toEqual([
      [{ message: '"/tasks" needs one of the Background commands, Subagents, or Workflows modules, which are off. Turn one on in Settings.', variant: "warning" }],
      [{ message: '"/mcp" needs the MCP servers module, which is off. Turn it on in Settings.', variant: "warning" }],
    ])
  })
})

describe("runtime-published Learn availability", () => {
  it("offers Learn and Fork only when published and reports the runtime's refusal of Learn", async () => {
    const [available, setAvailable] = createSignal(false)
    const builtInCommands = () => available() ? [BG_COMMAND, REFLECT_COMMAND, FORK_COMMAND] as const : [BG_COMMAND] as const
    const catalog = () => buildCommandCatalog(() => "ctrl+x", builtInCommands())
    const showToast = mock(() => {})
    const dispatch = mock(async () => ({ kind: "warning" as const, message: "Learning is disabled" }))
    const harness = createHarness({ builtInCommands, showToast, invoke: dispatch })

    expect(commandsToOptions(catalog()).map(option => option.id)).toEqual(["bg"])
    expect(harness.completableNames()).toEqual(["bg", "tasks"])
    expect(harness.dispatchableNames()).not.toContain("learn")
    setAvailable(true)
    expect(commandsToOptions(catalog()).map(option => option.id).sort()).toEqual(["bg", "fork", "learn"])
    expect(harness.completableNames()).toEqual(expect.arrayContaining(["fork", "learn"]))

    const result = harness.handleComposerSubmit("/learn")
    expect(typeof result === "boolean" ? result : await result.accepted).toBe(true)

    expect(dispatch).toHaveBeenCalledWith({ type: "command.invoke", id: "learn", revision: 1, sessionId: "chat-abc" })
    expect(showToast).toHaveBeenCalledWith({ message: "Learning is disabled", variant: "warning" })
  })
})

describe("runtime-published kernel commands", () => {
  it("executes discovered fork as one runtime invocation and foregrounds the session it answers", async () => {
    const dispatch = mock(async () => ({ kind: "focus-session" as const, sessionId: "chat-fork" }))
    const { deps, handleComposerSubmit } = createHarness({ invoke: dispatch, builtInCommands: () => [FORK_COMMAND] })

    const result = handleComposerSubmit("/fork")
    expect(typeof result === "boolean" ? result : await result.accepted).toBe(true)

    expect(dispatch).toHaveBeenCalledWith({ type: "command.invoke", id: "fork", revision: 1, sessionId: "chat-abc" })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(deps.focusSession).toHaveBeenCalledWith("chat-fork")
    expect(deps.sendMessage).not.toHaveBeenCalled()
  })

  it("names no session for fork outside a chat and shows the runtime's warning", async () => {
    const showToast = mock(() => {})
    const dispatch = mock(async () => ({ kind: "warning" as const, message: "No active session" }))
    const { deps, handleComposerSubmit } = createHarness({
      showToast,
      invoke: dispatch,
      builtInCommands: () => [FORK_COMMAND],
      signals: { sessionInputMode: () => null },
    })

    const result = handleComposerSubmit("/fork")
    expect(typeof result === "boolean" ? result : await result.accepted).toBe(true)

    expect(dispatch).toHaveBeenCalledWith({ type: "command.invoke", id: "fork", revision: 1 })
    expect(deps.focusSession).not.toHaveBeenCalled()
    expect(showToast).toHaveBeenCalledWith({ message: "No active session", variant: "warning" })
  })
})

describe("Chat as Default Landing — free text routing", () => {
  it.each([
    { name: "no foreground", input: { text: "hello" } },
    { name: "attachment only", input: { text: "", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "aW1n" }] } },
    { name: "slash text with an attachment", input: { text: "/describe [Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "aW1n" }] } },
  ] satisfies Array<{ name: string; input: ChatInput }>)("creates and delivers once for $name", async ({ input }) => {
    const h = createLandingHarness()

    expect(h.handleComposerSubmit(input)).toBe(true)
    // Composer clears the accepted buffer before creation changes its owner.
    expect(h.signals.foregroundTarget()).toBeUndefined()
    await h.entered
    expect(h.dispatch.mock.calls).toEqual([[{ type: "chat.open", initialMessage: input }]])
    expect(h.signals.foregroundTarget()?.kind).toBe("pending")
    expect(h.deps.sendMessage).not.toHaveBeenCalled()

    h.request.resolve({ ok: true, sessionId: "created" })
    expect(await h.settled()).toEqual({ kind: "foregrounded", sessionId: "created" })
    expect(h.signals.foregroundId()).toBe("created")
    expect(h.dispatch).toHaveBeenCalledTimes(1)
    expect(h.deps.sendMessage).not.toHaveBeenCalled()
    expect(h.deps.showToast).not.toHaveBeenCalled()
    expect(h.creator.recallFailedChat()).toBeNull()
  })

  it("ignores blank input and delivers text to the selected id while its detail is unavailable", () => {
    const h = createLandingHarness("selected")
    expect(h.handleComposerSubmit("   ")).toBe(false)
    expect(h.deps.sendMessage).not.toHaveBeenCalled()
    expect(h.handleComposerSubmit("hello")).toBe(true)
    expect(h.deps.sendMessage.mock.calls).toEqual([["selected", { text: "hello" }]])
    expect(h.runtimeMutations).not.toHaveBeenCalled()
    expect(h.dispatch).not.toHaveBeenCalled()
    expect(h.signals.foregroundId()).toBe("selected")
  })

  it.each([false, true])("retains a failed initial message without clearing a newer draft or focus (navigated: %s)", async (navigated) => {
    const h = createLandingHarness()
    const input: ChatInput = { text: "inspect [Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "aW1n" }] }
    expect(h.handleComposerSubmit(input)).toBe(true)
    await h.entered
    if (navigated) {
      h.signals.setForegroundId("later-chat")
      h.draftCache.set("later-chat", { text: "newer draft", pastes: [], attachments: [] })
    }

    h.request.resolve({ ok: false, error: "cannot create" })
    expect(await h.settled()).toEqual({ kind: "failed" })
    expect(h.signals.foregroundId()).toBe(navigated ? "later-chat" : undefined)
    if (navigated) expect(h.draftCache.get("later-chat").text).toBe("newer draft")
    expect(h.creator.recallFailedChat()).toEqual(input)
    expect(h.creator.recallFailedChat()).toBeNull()
    expect(h.showToast.mock.calls).toEqual([[{ message: "cannot create. Press Up in an empty prompt to restore your message.", variant: "error" }]])
    expect(h.deps.sendMessage).not.toHaveBeenCalled()
  })
})

describe("completableNames from descriptor projections", () => {
  it("includes static commands and aliases", () => {
    const { completableNames } = createHarness()
    const names = completableNames()
    expect(names).toEqual(expect.arrayContaining(["clear", "reset", "help", "exit", "quit", "sessions", "model", "settings"]))
  })
})
