import { hold, IDLE, READING, readingOf, shownOf, type Held } from "../../../../src/protocol/runtime/reading.js"
import { currentHeld } from "../../../../tests/helpers/current-held.js"
import { batch, createComponent, createRoot, createSignal } from "solid-js"
import type { FrontendActivity, FrontendMutation, ProtocolChatAttachment } from "../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { frameHost } from "../../test-support/undo-history-fixture.js"
import { createClientActions } from "../../client/actions.js"
import type { QueuedRecall } from "../../../../src/protocol/client/chat/chat-submissions.js"
import { DraftKeptRefusal } from "../../client/session/session-input.js"
import { createCommandRoster } from "../../client/commands/command-choices.js"
import type { RuntimeCommandCatalog } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import type { InlineSettingAction } from "../../client/settings-actions.js"
import { CHAT_SLOT, type ActiveModel } from "../../client/session/residents/active-model.js"
import { panelSeat, type PanelSeat } from "../../client/session-settings.js"
import type { ClientViewState } from "../../client/session/view-state.js"
import type { FrontendQuestionBlock } from "../../client/questions/question-answer.js"
import type { BudgetSummary } from "../../../../src/protocol/client/host/host-contract.js"
import type { RoleAssignmentView } from "../../../../src/protocol/auth/role-protocol-types.js"
import { ClientContext } from "../client-context.js"
import { fakeClient, fakeClientHost, fakePanelSettings, fakeSessionView, fakeSessionSummary, fakeViewState } from "../client-context-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import type { ComposerHandle } from "./composer.js"
import type { ComposerCheckpoint } from "../../client/input/input-reload-checkpoint.js"
import { ConversationBody } from "./conversation-body.js"
import { PersistentPane } from "../screens/persistent-pane.js"
import type { WorkflowAgentAddress } from "../../../../src/protocol/client/work/workflow/workflow-addresses.js"
import type { WorkflowAgentModel } from "../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { createElement, insert, MemoryElement, nodes, textContent, type FixtureEvent } from "../../test-support/render-ownership-host-fixture.js"

const heldSeat = (model: ActiveModel | undefined) => currentHeld(model && panelSeat(undefined, CHAT_SLOT, model))

const settle = async () => {
  for (let turn = 0; turn < 12; turn += 1) await Promise.resolve()
}

/** Mounts the real composer and action boundary with a deferred runtime
 *  acknowledgement. With `catalogLater`, the command catalog has not arrived
 *  when the composer mounts, until `arriveCatalog` publishes it. With
 *  `caret: "end"`, the textarea's caret sits at the end of its value, as a
 *  browser puts it after a programmatic value write; by default it sits at the start.
 *  With `activeModel`, the open session reports that model as the one it resolved.
 *  With `touch`, the page's primary pointer is coarse, as on a phone. With
 *  `storage`, the page's local storage reads and writes that map. */
export function mountComposerSubmission(options: { readonly inputScope?: string; readonly stale?: boolean; readonly catalogLater?: boolean; readonly catalog?: RuntimeCommandCatalog; readonly question?: FrontendQuestionBlock; readonly attentionAtMount?: boolean; readonly caret?: "end"; readonly activeModel?: ActiveModel; readonly touch?: boolean; readonly storage?: Map<string, string> } = {}) {
  const sent: { text: string; attachments: readonly ProtocolChatAttachment[] | undefined }[] = []
  const reports: string[] = []
  const commands: { name: string; args: string | undefined }[] = []
  const opened: string[] = []
  const prompts: string[] = []
  const confirmations: string[] = []
  const settings: InlineSettingAction[] = []
  /** The question projection's reading of each session, as the page keeps it:
   *  the open session's pending question follows the selection. */
  const [pendingQuestions, setPendingQuestions] = createSignal<ReadonlyMap<string, FrontendQuestionBlock>>(new Map())
  const projectQuestion = (sessionId: string, block: FrontendQuestionBlock | undefined) => setPendingQuestions((current) => {
    const next = new Map(current)
    if (block === undefined || block.answers !== undefined || block.cancelled === true) next.delete(sessionId)
    else next.set(sessionId, block)
    return next
  })
  if (options.question !== undefined) projectQuestion("chat", options.question)
  const [attention, setAttention] = createSignal(options.attentionAtMount ? { sessionId: "chat", sequence: 1 } : undefined)
  const openSession = (): string | undefined => "chat"
  const published: RuntimeCommandCatalog = options.catalog ?? {
    revision: 1,
    builtInCommands: [
      { id: "restart", title: "Restart", description: "Restart Flywheel", aliases: [], opens: "restart" },
      { id: "effort", title: "Effort", description: "The model of the transcript in view", aliases: [], opens: "models", target: { kind: "transcript-in-view" }, menu: { group: "top", rank: 20 } },
      { id: "model", title: "Models", description: "Every role's model", aliases: [], opens: "models", menu: { group: "top", rank: 30 } },
      { id: "status", title: "Status", description: "Show Flywheel's status", aliases: [], opens: "status", menu: { group: "top", rank: 100 } },
      { id: "bg", title: "Background work", description: "The session's background work", aliases: [], opens: "background", menu: { group: "top", rank: 200 } },
      { id: "shortcuts", title: "Keyboard shortcuts", description: "Every key chord", aliases: [], opens: "keyboard-shortcuts", menu: { group: "top", rank: 300 } },
      { id: "compact", title: "Compact session", description: "Compact", aliases: [], menu: { group: "chat", rank: 100 } },
      { id: "resume", title: "Resume", description: "Continue the session", aliases: [], opens: "resume" },
      { id: "usage", title: "Usage", description: "Usage", aliases: [], opens: "usage" },
      { id: "find", title: "Find in transcripts", description: "Search the transcripts", aliases: ["search"], opens: "find", menu: { group: "chat", rank: 200 } },
      { id: "inspect", title: "Inspect", description: "View service status and reauthenticate", aliases: [] },
      { id: "stats", title: "Stats", description: "See tokens, cost, and speed", aliases: [] },
      { id: "review", title: "Review", description: "Probe a change", aliases: ["probe", "examine"] },
      { id: "help", title: "Commands", description: "Every command", aliases: [], opens: "commands", menu: { group: "more", rank: 10 } },
      { id: "profile", title: "Active profile", description: "Switch the credential profile", aliases: [], opens: "auth-profiles" },
      { id: "auth", title: "Authentication", description: "Sign in", aliases: ["login"], opens: "settings", target: { kind: "place", place: "authentication" } },
      { id: "available", title: "Available models", description: "Choose which models Flywheel can use", aliases: [], opens: "provider-models" },
    ],
    offCommands: [{ id: "drain", aliases: ["sweep"], modules: ["Papercuts"] }],
  }
  const roster = createCommandRoster()
  if (options.catalogLater !== true) roster.accept(published)
  const [listed, setState] = createSignal<ClientViewState>(fakeViewState({
    sessionId: openSession(), rootSessionId: "chat", chatSessionId: "chat", sessions: [fakeSessionSummary({ id: "chat", kind: "chat", title: "Chat", admittedActions: [] })],
    children: [], blocks: options.question === undefined ? [] : [options.question], windowCurrent: true, localSubmissions: [],
    groups: {}, bodies: {}, streamingToolText: {}, visibleMessageCount: 0,
    atTail: true, hasBefore: false, status: "ready", stage: "ready",
    settledOutputPosition: null, appliedOutputPosition: 1, startBlockIndex: 0,
    builtInCommands: roster.builtInCommands,
    offCommands: roster.offCommands,
    providers: [], busy: false, interruptible: false,
    roleAssignments: (sessionId) => {
      // The runtime has no role reading for item "unread".
      const selection = sessionId === "child" ? { model: "child-model", effort: "medium" } : sessionId.startsWith("member-") && sessionId !== "member-unread" ? { model: "gpt-6-luna", effort: "high" } : undefined
      // The child's Chat role names another model, which its composer must not show.
      const assignments: RoleAssignmentView["assignments"] = sessionId === "child" ? { chat: { model: "wrong-chat", effort: "low" } } : {}
      return selection === undefined ? undefined : { assignments, serving: { slot: { kind: "role", roleId: "chat" }, selection } }
    },
    subscribeRoleAssignments: () => () => {},
    subscribeStatus: () => () => {},
    projectRoot: "/work/store", projectShell: "Bash", executionCwd: "/work/store",
    panelSettings: currentHeld(fakePanelSettings({ moduleIds: ["bash"], compactionThreshold: 270_000, workflowMode: "ask" })),
    seat: heldSeat(options.activeModel),
  }))
  /** A selected workflow child, which no catalog lists (ARCH-PROTOCOL-048), with a
   *  agent running or with none, as the runtime reports it. */
  const [workflow, setWorkflow] = createSignal<{ readonly running: boolean }>()
  const [activity, setActivity] = createSignal<FrontendActivity>()
  /** The item that an open agent view's composer addresses. */
  const [address, setAddress] = createSignal<WorkflowAgentAddress>()
  const [agent, setAgent] = createSignal<WorkflowAgentModel>()
  /** The sessions of the open workflow whose agents completed, as its module reports them. */
  const [completedMembers, setCompletedMembers] = createSignal<readonly string[]>([])
  const budget: BudgetSummary = { totalsLoading: true, compactionThreshold: 100_000 }
  let shownSeat: Held<PanelSeat> = IDLE
  /** The seat as the page's session store reads it: an agent's from its roles, a chat's as the test names it. */
  const seatInView = (sessionId: string | undefined): Held<PanelSeat> => {
    const followsRoles = sessionId !== undefined && (sessionId.startsWith("member-") || listed().children.some(({ id }) => id === sessionId))
    const serving = followsRoles ? listed().roleAssignments(sessionId)?.serving : undefined
    const reading = !followsRoles ? readingOf(listed().seat) : serving === undefined ? READING : { kind: "ready" as const, value: panelSeat(sessionId, serving.slot, serving.selection) }
    shownSeat = hold(shownSeat, sessionId ?? "defaults", reading)
    return shownSeat
  }
  const state = (): ClientViewState => {
    const pendingQuestion = pendingQuestions().get(listed().sessionId ?? "")
    const current = { ...listed(), ...(pendingQuestion === undefined ? {} : { pendingQuestion }), budget, activity: activity(), transcriptAvailable: true }
    const selected = workflow()
    if (selected === undefined) return { ...current, seat: seatInView(current.sessionId) }
    const memberId = `member-${agent()?.agentNodeId ?? "json"}`
    const memberState = agent()?.state
    return {
      ...current,
      sessionId: memberId,
      seat: seatInView(memberId),
      children: [fakeSessionSummary({
        id: memberId, kind: "workflow-agent", title: "Debug", parentSessionId: "chat",
        admittedActions: memberState === "done" ? [] : ["session.send", "chat.interrupt", "chat.resume", "session.delete"],
      })],
      interruptible: selected.running && (memberState === undefined || memberState === "running"),
    }
  }
  let accept = () => {}
  let refuse = (_cause: Error) => {}
  // The session's failed-send owner, reduced to the one message it answers:
  // a refused send is what the next recall hands back.
  let failed: { text: string; attachments: readonly ProtocolChatAttachment[] } | undefined
  // While held, a command or a recall waits for `answer`, as one does over a slow link.
  let held: (() => void)[] | undefined
  const answered = () => (held === undefined ? Promise.resolve() : new Promise<void>((resolve) => { held?.push(resolve) }))
  let recalls = 0
  // What the submissions owner answers Up: history at once until a test
  // queues a message, and then this answer from the runtime.
  let queuedRecall: QueuedRecall | undefined
  // The session each interrupt reached, in order.
  const interrupts: (string | undefined)[] = []
  const interruptTargets: (readonly string[] | undefined)[] = []
  // The entry each failed-send recall named; Up names none, so the newest returns.
  const recalledEntries: (string | undefined)[] = []
  const questionAnswers: { readonly toolUseId: string; readonly answers: unknown }[] = []
  const questionSkips: string[] = []
  const resumes: (string | undefined)[] = []
  const session = fakeSessionView({
    async resume() { resumes.push(state().sessionId); return undefined },
    get sessionId() { return state().sessionId },
    get destination() { return created === undefined || created !== state().sessionId ? {} : { created: true as const } },
    async newChat() {
      await answered()
      created = "fresh"
      if (state().sessionId === undefined) setState(current => ({ ...current, sessionId: created }))
      return created
    },
    send(text: string, attachments?: readonly ProtocolChatAttachment[]) {
      sent.push({ text, attachments })
      return new Promise<void>((resolve, reject) => {
        accept = resolve
        refuse = (cause) => { failed = { text, attachments: attachments ?? [] }; reject(cause) }
      })
    },
    recallLocal(entryId?: string) {
      recalledEntries.push(entryId)
      const recalled = failed
      failed = undefined
      return recalled === undefined ? undefined : { kind: "input" as const, input: recalled }
    },
    invokeCommand: async (_sessionId, name, args) => { commands.push({ name, args }); await answered(); return options.stale ? { kind: "stale" } : { kind: "none" } },
    recallQueued: () => {
      const answer = queuedRecall
      if (answer === undefined) return { kind: "history" }
      recalls += 1
      return answered().then(() => answer)
    },
    answer: async (toolUseId, answers) => { questionAnswers.push({ toolUseId, answers }); await answered(); if (questionRefusal !== undefined) throw new Error(questionRefusal) },
    cancelQuestion: async (toolUseId) => { questionSkips.push(toolUseId); await answered() },
    interrupt: async (targets) => { interrupts.push(state().sessionId); interruptTargets.push(targets) },
    workspace: {
      recordCommandUse: async () => {},
      projectFiles: async () => ({ entries: [{ path: "src/app.ts", directory: false }], total: 1 }),
      commands: roster,
    },
  })
  let questionRefusal: string | undefined
  const shells: FrontendMutation[] = []
  let shellFailure: string | undefined
  const listeners = new Set<Parameters<RuntimeConnection["onStateChange"]>[0]>()
  const connection = fakeRuntimeConnection({
    queries: { restartReadiness: () => ({ kind: "ready", serviceStart: "one" }) },
    mutations: { "bash.run": async mutation => {
      shells.push(mutation)
      await answered()
      return shellFailure ? { ok: false, error: shellFailure } : { ok: true }
    } },
  }, {
    onStateChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
  /** The chat the runtime created for the new chat's first message. */
  let created: string | undefined
  const actions = createClientActions({
    session, connection, capabilities: {},
    report: (_severity, message) => { reports.push(message) },
    // A command that opens a surface opens it through the client's own table, as on a page.
    captureSurfaceOpener: () => (surface, _sessionId, opening) => client.openSurface(surface, opening),
  })
  const client = fakeClient({
    connection,
    actions: {
      ...actions,
      applySetting: async (action) => { settings.push(action); return { kind: "applied" } },
    },
    state,
    submissionHeld: () => state().stage !== "ready",
    attention,
    session,
    report: (_severity, message) => { reports.push(message) },
    openSheet: (id, focus) => { opened.push(focus?.kind === "switch-profile" ? `${id}:${focus.name}` : focus?.kind === "pick-profile" ? `${id}:pick` : id) },
    openFind: (query) => { opened.push(query === undefined ? "find" : `find:${query}`) },
    host: fakeClientHost(options.inputScope ? { inputScope: options.inputScope } : {}),
    confirm: async (request) => { confirmations.push(request.title); return false },
    prompt: async (request) => { prompts.push(request.title); return undefined },
  })
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const previousResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver")
  const previousMutationObserver = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver")
  const previousComputedStyle = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle")
  const previousMatchMedia = Object.getOwnPropertyDescriptor(globalThis, "matchMedia")
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  type CapturedKey = { key: string; shiftKey: boolean; preventDefault(): void; stopPropagation(): void }
  const captures = new Set<(event: CapturedKey) => void>()
  const frames = frameHost()
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    ...frames.page,
    addEventListener(type: string, listener: (event: CapturedKey) => void, capture?: boolean) { if (type === "keydown" && capture) captures.add(listener) },
    removeEventListener(type: string, listener: (event: CapturedKey) => void) { if (type === "keydown") captures.delete(listener) },
  } })
  // Submission tests have no layout engine; the height publisher's own tests drive resize delivery.
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: class {
    observe() {}
    disconnect() {}
  } })
  Object.defineProperty(globalThis, "MutationObserver", { configurable: true, writable: true, value: class {
    observe() {}
    disconnect() {}
  } })
  // The transcript measures the sent messages that history reads.
  Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, writable: true, value: () => ({ lineHeight: "20" }) })
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true, value: (query: string) => ({ matches: query === (options.touch ? "(pointer: coarse)" : "(pointer: fine)") }) })
  const storage = options.storage
  if (storage) Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value) }, removeItem: (key: string) => { storage.delete(key) } } })
  return createRoot((dispose) => {
    const root = createElement("root")
    const modelButton = () => nodes(root).find((node) => node.properties.class === "composer-model")
    let handle: ComposerHandle | undefined
    insert(root, createComponent(ClientContext.Provider, {
      value: client,
      get children() {
        return <PersistentPane active={true} takeover={undefined}>
          <ConversationBody register={(registered: ComposerHandle) => { handle = registered }}
            input={() => address() === undefined && agent() === undefined ? undefined : { placeholder: address()?.placeholder ?? "This agent is read-only", wordsOnly: true, hidden: false, finished: (sessionId) => completedMembers().includes(sessionId) }} />
        </PersistentPane>
      },
    }))
    // SAFETY: the fixture renders one composer slot through PersistentPane.
    const slot = nodes(root).find((node) => node.properties.class === "composer-slot")!
    // SAFETY: PersistentPane inserts the slot directly into its resident pane.
    const pane = slot.parent!
    const field = () => {
      const node = nodes(root).find((candidate) => candidate.tag === "textarea" && candidate.parent?.properties.class === "composer-field")
      if (!node) throw new Error("Composer has no textarea")
      return node
    }
    const sendButton = () => {
      const node = nodes(root).find((candidate) => candidate.properties.class === "composer-send")
      if (!node) throw new Error("Composer has no send button")
      return node
    }
    const dispatch = (node: ReturnType<typeof createElement>, name: string, event: FixtureEvent) => {
      const handler = node.properties[name]
      if (typeof handler !== "function") throw new TypeError(`No ${name} handler`)
      handler(event)
    }
    const rows = () => nodes(root).filter((node) => node.properties.role === "option")
    const label = (node: ReturnType<typeof createElement>) => {
      // A setting row shows the label Settings gives it.
      const text = nodes(node).find((candidate) => candidate.properties.class === "panel-label" || candidate.properties.class === "sheet-row-label")
      if (!text) throw new Error("Panel row has no label")
      return textContent(text)
    }
    // The composer reads its textarea's value and caret on edge keys; the
    // memory host keeps the bound value in `properties`.
    let selection: readonly [number, number] | undefined
    const textarea = (): ReturnType<typeof createElement> => {
      const node = field()
      if (!("value" in node)) {
        const caret = () => (options.caret === "end" ? String(node.properties.value ?? "").length : 0)
        Object.defineProperties(node, {
          value: { get: () => node.properties.value ?? "" },
          selectionStart: { get: () => selection?.[0] ?? caret() },
          selectionEnd: { get: () => selection?.[1] ?? caret() },
          setSelectionRange: { value(start: number, end: number) { selection = [start, end] } },
        })
      }
      return node
    }
    /** Presses a key in the textarea. True when the page took it, false when
     *  the browser's own edit follows, such as the line that Return adds. */
    const key = (pressed: string, isComposing = false): boolean => {
      let stopped = false
      let taken = false
      const event = { key: pressed, isComposing, shiftKey: false, preventDefault() { taken = true }, stopPropagation() { stopped = true } }
      for (const capture of captures) capture(event)
      if (!stopped) dispatch(textarea(), "onKeyDown", event)
      return taken
    }
    /** Presses a key while the page body has the keyboard. With `taken`, a
     *  document listener acted on the key first and prevented its default. */
    const pressOutside = (pressed: string, taken: boolean) => {
      textarea()
      const previousElement = Object.getOwnPropertyDescriptor(globalThis, "Element")
      Object.defineProperty(globalThis, "Element", { configurable: true, value: MemoryElement })
      try {
        const event = Object.assign(new Event("keydown", { cancelable: true }), { key: pressed, ctrlKey: false, metaKey: false, altKey: false, isComposing: false })
        if (taken) event.preventDefault()
        globalThis.dispatchEvent(event)
      } finally {
        if (previousElement) Object.defineProperty(globalThis, "Element", previousElement)
        else Reflect.deleteProperty(globalThis, "Element")
      }
    }
    let filePicks = 0
    const file = nodes(root).find((node) => node.tag === "input" && node.properties.type === "file")
    if (!file) throw new Error("Composer has no file input")
    Object.defineProperty(file, "click", { value() { filePicks += 1 } })
    return {
      sent, reports, commands, opened, prompts, confirmations, settings, rows, key, pressOutside, questionAnswers, questionSkips,
      shells,
      shellFailure: (message: string) => { shellFailure = message },
      reconnect() {
        for (const next of ["recovering", "connected"] as const) {
          for (const listener of listeners) listener(next)
        }
      },
      disableShell: () => setState(current => ({ ...current, settings: fakePanelSettings({ moduleIds: [] }) })),
      publish: (changes: Partial<ClientViewState>) => setState(current => ({ ...current, ...changes })),
      selectText: (start: number, end: number) => { textarea(); selection = [start, end] },
      selection: () => selection,
      field,
      sendButton,
      stage: (stage: ClientViewState["stage"]) => setState((current) => ({ ...current, stage })),
      appendInput: (sessionId: string, text: string) => handle?.appendInput(sessionId, { text }),
      /** The editor's "Add selection to chat". */
      insertText: (text: string) => handle?.insertText(text),
      /** The open transcript shows these messages as sent, oldest first. */
      publishSent: (texts: readonly string[]) => setState((current) => ({ ...current, blocks: texts.map((content, index) => ({ kind: "userMessage" as const, id: `sent-${index}`, content, timestamp: index, pending: false, injected: false })) })),
      completeSubagent: () => setState((current) => ({ ...current, children: [fakeSessionSummary({ id: "child", kind: "subagent", parentSessionId: "chat", title: "Finished child", admittedActions: [], runOutcome: "completed" })] })),
      capture: () => {
        if (!handle || !("capture" in handle) || typeof handle.capture !== "function") throw new Error("Composer cannot capture owned input")
        return handle.capture()
      },
      adopt: (checkpoint: ComposerCheckpoint) => {
        if (!handle || !("adopt" in handle) || typeof handle.adopt !== "function") throw new Error("Composer cannot adopt owned input")
        handle.adopt(checkpoint)
      },
      openSubagent: (sessionId = "child") => setState((current) => ({ ...current, sessionId, children: [fakeSessionSummary({ id: sessionId, kind: "subagent", title: "Working child", parentSessionId: sessionId === "child" ? "chat" : "child", admittedActions: ["session.send"] })] })),
      filePicks: () => filePicks,
      openAttachments() {
        const button = nodes(root).find((node) => node.properties.class === "composer-attach")
        if (!button) throw new Error("Composer has no attachment button")
        dispatch(button, "onClick", {})
      },
      attachmentMenuOpen: () => nodes(root).some((node) => node.properties.role === "menu"),
      menuItems: () => nodes(root).filter((node) => node.properties.role === "menuitem").map(textContent),
      pickMenu(item: string) {
        const row = nodes(root).find((node) => node.properties.role === "menuitem" && textContent(node) === item)
        if (!row) throw new Error(`No menu item: ${item}`)
        dispatch(row, "onClick", {})
      },
      /** The open chat waits to continue. */
      stopChat: () => setState((current) => ({ ...current, interruptible: false, sessions: [fakeSessionSummary({ id: "chat", kind: "chat", title: "Chat", admittedActions: ["chat.resume"] })] })),
      openStoppedSubagent: (runOutcome: "failed" | "partial" = "failed") => setState((current) => ({ ...current, sessionId: "child", children: [fakeSessionSummary({ id: "child", kind: "subagent", title: "Stopped child", admittedActions: ["subagent.resume"], runOutcome })] })),
      paneHeight: () => pane.properties["style:--fw-composer-height"],
      wrapperHeight: () => slot.properties["style:--fw-composer-height"],
      recalls: () => recalls,
      recalledEntries,
      /** The Edit control under the failed entry `entryId` in the transcript. */
      edit(entryId: string) {
        textarea()
        handle?.recallLocal(entryId)
      },
      hold() { held = [] },
      async answer() { const waiting = held ?? []; held = undefined; for (const resolve of waiting) resolve(); await settle() },
      /** The agent works. */
      work: () => setState((current) => ({ ...current, busy: true })),
      /** The transcript shows a queued message, which Up asks the runtime for. */
      queue(answer: QueuedRecall = { kind: "input", input: { text: "queued words\n[File #1 a.txt]", attachments: [{ marker: "[File #1 a.txt]", mediaType: "text/plain", name: "a.txt", data: "YQ==" }] } }) { queuedRecall = answer },
      publishActivity: setActivity,
      /** What the page hears of the input in the box. */
      composing: () => session.workspace.drafts.composing?.(),
      activityText: () => nodes(root).filter(node => node.properties.class === "activity-status").map(textContent).join(""),
      placeholder: () => field().properties.placeholder,
      sendWorking: () => sendButton().properties["aria-busy"] === true,
      /** The send control's accessible name. */
      sendLabel: () => sendButton().properties["aria-label"],
      labels: () => rows().map(label),
      actionLabels: () => nodes(root).filter((node) => node.properties.class === "composer-stop" || node.properties.class === "composer-send").map((node) => node.properties["aria-label"]),
      controlTitles: () => nodes(root).filter((node) => node.properties.class === "composer-stop").map((node) => node.properties.title),
      selected: () => rows().filter((node) => node.properties["aria-selected"] === true).map(label),
      sections: () => nodes(root).filter((node) => node.properties.class === "panel-section").map(textContent),
      values: () => nodes(root).filter((node) => node.properties.class === "panel-value").map(textContent),
      refresh: () => setState((current) => ({ ...current, panelSettings: currentHeld(fakePanelSettings({ ...shownOf(current.panelSettings), compactionThreshold: 300_000 })) })),
      interrupts,
      interruptTargets,
      interruptCommand: () => { if (client.state().interruptible) actions.interrupt() },
      /** Opens the agent view of item `target` in the open workflow. With
       *  `completed`, the same update completes the agent of that item. */
      openAgent: (target: string | undefined, agentState: WorkflowAgentModel["state"] = "running", completed?: string) => batch(() => {
        setAddress(target === undefined ? undefined : { target, label: `item ${target}`, placeholder: `Message item ${target}` })
        const agentNodeId = target ?? "finished"
        const done = agentState === "done" ? agentNodeId : completed
        if (done !== undefined) setCompletedMembers((current) => [...current, `member-${done}`])
        setAgent({ agentNodeId, follow: true, kind: "list", phaseId: "map", next: "Next agent 1/1", state: agentState, stateText: agentState, emptyText: "", label: agentNodeId, definitionId: "work", name: agentNodeId, running: agentState === "running", current: false, history: [] })
      }),
      closeAgent() { setAgent(undefined); setAddress(undefined) },
      /** Opens the workflow child with an agent running or with none. */
      openWorkflow: (running: boolean) => setWorkflow({ running }),
      closeWorkflow: () => setWorkflow(undefined),
      /** The composer's model reading, by its accessible name. */
      model: () => modelButton()?.properties["aria-label"],
      modelButton,
      modelText: () => { const button = modelButton(); return button === undefined ? "" : textContent(button) },
      setActiveModel: (activeModel: ActiveModel) => setState((current) => ({ ...current, seat: heldSeat(activeModel) })),
      /** Opens another listed chat in the pane. */
      openChat: (sessionId: string) => setState((current) => ({ ...current, sessionId })),
      /** The runtime answers the new chat's first message with its chat. */
      openCreated: (sessionId: string) => { created = sessionId; setState((current) => ({ ...current, sessionId })) },
      /** Leaves the open session, as before the first chat exists. */
      leaveSession: () => setState((current) => ({ ...current, sessionId: undefined })),
      /** The open session's window holds a question nobody answered, and
       *  the window is current on the lane, or is a kept one not merged yet. */
      publishQuestion(current: boolean) {
        const block: FrontendQuestionBlock = { kind: "question", toolUseId: "ask", timestamp: 1, questions: [{ question: "Which file?", header: "File", multiSelect: false, choices: [{ kind: "option", choiceId: "file", label: "a.ts" }, { kind: "freeform", label: "Other" }] }] }
        projectQuestion(listed().sessionId ?? "", block)
        setState((current_) => ({ ...current_, windowCurrent: current, blocks: [block] }))
      },
      /** The open window is a kept one that has not merged since the lane broke. */
      unmerged: () => setState((current) => ({ ...current, windowCurrent: false })),
      /** The merge after a lane break lands: the window is current again. */
      merged: () => setState((current) => ({ ...current, windowCurrent: true })),
      /** The open session's transcript shows the block, and the question
       *  projection names it while it waits, as the runtime publishes both. */
      publishQuestionBlock(block: FrontendQuestionBlock | undefined) {
        projectQuestion(listed().sessionId ?? "", block)
        setState((current) => ({ ...current, blocks: block === undefined ? [] : [block] }))
      },
      /** The question projection settles the open session's question; the
       *  transcript, which did not receive the settlement, still shows it waiting. */
      settleOutsideTranscript: () => projectQuestion(listed().sessionId ?? "", undefined),
      /** Opens the chat again after the page dropped it: its window is not
       *  current yet, and its question reading has not answered. */
      returnToDropped() {
        projectQuestion("chat", undefined)
        setState((current) => ({ ...current, sessionId: "chat", windowCurrent: false }))
      },
      attend: () => setAttention((current) => ({ sessionId: "chat", sequence: (current?.sequence ?? 0) + 1 })),
      elements: () => nodes(root),
      /** A control beside the composer, such as a session row. */
      outside: createElement("button"),
      /** The runtime refuses every later answer with this reason. */
      refuseQuestion: (reason: string) => { questionRefusal = reason },
      /** Whether the message box is laid out. */
      boxShown: () => {
        const style = field().parent?.properties.style
        return !(typeof style === "object" && style !== null && "display" in style && style.display === "none")
      },
      questionField(fieldLabel: string) {
        const found = nodes(root).find((node) => node.tag === "textarea" && node.properties["aria-label"] === fieldLabel)
        if (!found) throw new Error("Question field is not mounted")
        return found
      },
      typeQuestion(fieldLabel: string, text: string) {
        const questionField = nodes(root).find((node) => node.tag === "textarea" && node.properties["aria-label"] === fieldLabel)
        if (!questionField) throw new Error("Question field is not mounted")
        dispatch(questionField, "onInput", { currentTarget: Object.assign(questionField, { value: text }) })
      },
      settle,
      clickQuestion(controlLabel: string) {
        const control = nodes(root).find((node) => node.tag === "button" && (node.properties["aria-label"] === controlLabel || textContent(node) === controlLabel
          || nodes(node).some((part) => part.properties.class === "question-choice-title" && textContent(part) === controlLabel)))
        if (!control) throw new Error(`No question control: ${controlLabel}`)
        dispatch(control, "onClick", {})
      },
      resumeOffered: () => nodes(root).some((node) => node.properties["aria-label"] === "Resume"),
      /** The session of each Resume that reached the runtime session. */
      resumes,
      question: () => nodes(root).some((node) => node.properties.class === "command-panel question-panel"),
      publishBackground: (pending: boolean) => setState((current) => ({
        ...current,
        processStatus: {
          activeForegroundBashToolCallIds: [],
          processorHeldToolCallIds: [],
          activeBackgroundCommands: pending ? [{ id: "background", description: "Review", toolUseId: "background", startedAtMs: 1, model: "model" }] : [],
        },
      })),
      text: () => field().properties.value,
      /** How many times the page emptied the browser's undo history. */
      undoCleared: frames.cleared,
      disabled: () => sendButton().properties.disabled,
      editable: () => !field().properties.disabled,
      attachmentCount: () => nodes(root).filter((node) => node.properties.class === "attachment-chip").length,
      type(text: string) {
        selection = undefined
        dispatch(field(), "onInput", { currentTarget: { value: text, selectionStart: text.length, style: {}, scrollHeight: 20 } })
      },
      send: () => dispatch(sendButton(), "onClick", {}),
      enter: () => key("Enter"),
      remove(name: string) {
        const button = nodes(root).find((node) => node.properties["aria-label"] === `Remove ${name}`)
        if (!button) throw new Error(`No attachment ${name}`)
        dispatch(button, "onClick", {})
      },
      async attach(name: string, type = "text/plain") {
        const input = nodes(root).find((node) => node.tag === "input" && node.properties.type === "file")
        if (!input) throw new Error("Composer has no file input")
        dispatch(input, "onChange", { currentTarget: { files: [new File(["contents"], name, { type })], value: name } })
        await settle()
      },
      async accept() { accept(); await settle() },
      /** The runtime's command catalog reaches the session's roster, and the
       *  page's view state is rebuilt from it a moment later, as on a page. */
      async arriveCatalog() {
        roster.accept(published)
        await settle()
        setState((current) => ({ ...current, builtInCommands: roster.builtInCommands, offCommands: roster.offCommands }))
        await settle()
      },
      async refuse(kind?: "handoff") {
        refuse(kind === "handoff" ? new DraftKeptRefusal("This agent has started its handoff and cannot read another message. Your draft was kept.") : new Error("This workflow cannot accept the message"))
        await settle()
      },
      dispose() {
        dispose()
        if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument)
        else Reflect.deleteProperty(globalThis, "document")
        if (previousResizeObserver) Object.defineProperty(globalThis, "ResizeObserver", previousResizeObserver)
        else Reflect.deleteProperty(globalThis, "ResizeObserver")
        if (previousMutationObserver) Object.defineProperty(globalThis, "MutationObserver", previousMutationObserver)
        else Reflect.deleteProperty(globalThis, "MutationObserver")
        if (previousComputedStyle) Object.defineProperty(globalThis, "getComputedStyle", previousComputedStyle)
        else Reflect.deleteProperty(globalThis, "getComputedStyle")
        if (previousMatchMedia) Object.defineProperty(globalThis, "matchMedia", previousMatchMedia)
        else Reflect.deleteProperty(globalThis, "matchMedia")
        if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage)
        else Reflect.deleteProperty(globalThis, "localStorage")
      },
    }
  })
}
