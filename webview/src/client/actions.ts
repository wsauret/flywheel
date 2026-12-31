import type { RuntimeConnection } from "../../../src/protocol/client/runtime/connection.js"
import type { AgentInputAnswer, PendingQuestionView } from "../../../src/protocol/session/question-protocol-types.js"
import { questionExplanation } from "../../../src/protocol/client/chat/questions/question-explanation.js"
import type { ProjectFileEntry, TranscriptSearchRequest, TranscriptSearchResult } from "../../../src/protocol/transcript/transcript-protocol-types.js"
import type { CommandOutcome } from "../../../src/protocol/commands/command-catalog-protocol-types.js"
import type { CommandRoute } from "./commands/command-choices.js"
import type { CaptureSurfaceOpener } from "../../../src/protocol/client/commands/surface-presentation.js"
import { projectReleased, type FrontendMutation, type ProtocolChatAttachment, type SessionTitlePatch } from "../../../src/protocol/runtime/app-service-types.js"
import type { LocalRecall, QueuedRecall } from "../../../src/protocol/client/chat/chat-submissions.js"
import { UNCONFIRMED_SHELL_COMMAND } from "../../../src/protocol/client/chat/person-shell.js"
import { routeSlashToken, UNKNOWN_COMMAND_NOTICE, type SlashRoute } from "../../../src/protocol/client/commands/slash-route.js"
import { offCommandRefusal } from "../../../src/protocol/client/commands/off-command.js"
import type { HostCapabilities } from "../host.js"
import { actionKey, controlActionKey } from "./action-key.js"
import { describeFailure } from "./format/failure-message.js"
import type { SessionView } from "./session/session-state.js"
import type { SessionLink } from "./session/navigation/session-navigation.js"
import { desktopPermissionRefusal } from "./notifications/desktop-notifier.js"
import { DraftKeptRefusal } from "./session/session-input.js"
import { applyInlineSetting, settingKeys, type InlineSettingAction, type SettingOutcome } from "./settings-actions.js"
import { settingsTargetOf, type SettingsTarget } from "./session-settings.js"
import type { MutationEvidenceReader } from "../../../src/protocol/client/chat/transcript/mutation-evidence.js"

/** What owns a typed slash token: a command the catalog lists, or a refusal
 *  for a command that only a turned-off module provides or that is retired. */
export type SlashOwner =
  | { readonly kind: "command"; readonly command: CommandRoute }
  | { readonly kind: "refused"; readonly refusal: string }

/** Everything the components can do, as one object.
 *
 *  Components never dispatch to the session view or the host directly. Every action
 *  goes through here so a failed dispatch is reported once, in words, instead
 *  of being lost in a rejected promise nobody awaited: a user's message not
 *  arriving must never look like an agent that chose to ignore it.
 *
 *  An action that acts on something is recorded under its `actionKey` in the
 *  workspace's ledger, so the control that started it can show that it works,
 *  in every view. A call under a key that is already running joins that work
 *  and returns its result: five taps on one control make one request. Writes that each check
 *  what the one before them changed run in order instead, under a queue. */
export interface ClientActions {
  /** Runs `work` under `key` and reports a failure once, answering whether it
   *  succeeded. A call while `key` runs joins the running work instead. For a
   *  surface that dispatches on its own, such as a sheet or a module.
   *  `onFailure` replaces the generic report when the surface has its own
   *  words for the failure. */
  run<T>(key: string, work: () => Promise<T>, onFailure?: (cause: unknown) => void): Promise<boolean>
  /** Runs `work` under `key` after every running action of `queue`, for
   *  writes that each state what the one before them left. A call under
   *  `key` while it is the newest of its queue joins it; otherwise it waits
   *  its turn, so the latest choice lands last. `queue` reads working while
   *  any of its actions runs. */
  runInOrder<T>(queue: string, key: string, work: () => Promise<T>, onFailure?: (cause: unknown) => void): Promise<boolean>
  /** Whether an action under `key`, or any action of the queue `key`, is
   *  running. Reactive, and a reader wakes only when its own answer changes. */
  working(key: string): boolean
  /** Sends text and files, returning whether the runtime accepted them. Reports a failure once.
   *  Empty text is allowed when files are attached. */
  send(text: string, attachments?: readonly ProtocolChatAttachment[]): Promise<boolean>
  /** Launch once in the displayed chat, opening an empty one if needed. Return the accepting chat id, or report the failure. */
  runShell(source: string | undefined, command: string): Promise<string | undefined>
  /** Interrupts or resumes the open session. Workflow targets select items or agents; omitted targets act on the whole workflow. */
  interrupt(targets?: readonly string[]): void
  resume(targets?: readonly string[]): void
  /** Cancels a session that answers a parent's tool call, which ends the call. */
  stop(sessionId: string): void
  /** Hears of each place in this project that the person chooses: a session, a new session, or a found message. Also
   *  the one that already shows, because a tap on it says that the person stays. */
  onPlaceChosen(listener: () => void): () => void
  /** Moves to a new session at once. A tap while one is being created joins it
   *  in the session, which also moves the pane back to it. On an unused
   *  session the pane stays, and the prompt takes the focus. */
  newSession(): void
  /** Moves to `sessionId` at once. `link` is what the tap knew: the name the
   *  person tapped and the session the link sat in, which the pane shows
   *  until the session's own row says them. */
  selectSession(sessionId: string, link?: SessionLink): void
  removeSession(sessionId: string): void
  closeSession(sessionId: string): void
  /** Renames the session after every rename of it that still runs, so the last names stand. Rejects with the reason,
   *  which the dialog that holds the typed names says. */
  renameSession(sessionId: string, patch: SessionTitlePatch): Promise<void>
  /** The person's marks from the list (PI-INTERACTION-187): a chat marked
   *  unread is read again the next time the person is at it. */
  markRead(sessionId: string): void
  markUnread(sessionId: string): void
  /** Whether Close, Cancel, Delete, or Rename of `sessionId` runs. Every
   *  surface that names the session reads it here, such as its list row and
   *  the open chat's title, so an action started anywhere shows on both.
   *  Reactive. */
  sessionWorking(sessionId: string): boolean
  loadOlder(): Promise<boolean>
  loadNewer(): Promise<boolean>
  loadAround: SessionView["loadAround"]
  /** Whether the shown chat reads the rest of its history in the background. */
  readAhead(on: boolean): void
  jumpToLatest(): void
  searchTranscripts(request: TranscriptSearchRequest): Promise<TranscriptSearchResult>
  /** Project files and folders matching `query`, best first, for a mention.
   *  Rejects when the list cannot be read, and the caller says why. */
  projectFiles(query: string, limit: number): Promise<readonly ProjectFileEntry[]>
  /** Answers the identity of the block the transcript landed on, if any. */
  openAround: SessionView["openAround"]
  /** Locate the text before the docked question. A missing window or cancellation gives no target. */
  questionExplanation(question: PendingQuestionView, signal: AbortSignal): ReturnType<typeof questionExplanation>
  compact(): void
  /** Dispatches and records one command. On refusal or failure each caller
   *  gets its own callback after submission, even when calls join. */
  invokeCommand(name: string, args?: string, onRefused?: () => void): void
  /** Whether this command or an alias runs here, including while waiting
   *  for a New chat the person already started. Reactive. */
  commandWorking(sessionId: string | undefined, name: string, args?: string): boolean
  /** Records a command for the terminal menu ranking. */
  recordCommandUse(name: string): void
  /** Routes a typed slash token by the session's command catalog, through the
   *  rule every client shares (`routeSlashToken`): a token the catalog lists
   *  is a command, a token only a turned-off module provides answers that
   *  module's refusal, and before the catalog arrives any other token waits
   *  for it. */
  routeSlashCommand(name: string): SlashRoute<SlashOwner>
  answer(toolUseId: string, answers: { readonly [question: string]: AgentInputAnswer }): void
  /** Consume the next list opening owed to an answer or skip, even while its reply is pending. */
  takeQuestionReturn(): boolean
  cancelQuestion(toolUseId: string): void
  terminateBackground(sessionId: string, toolUseId: string): void
  detachBash(toolUseId: string): void
  hydrateBody(blockId: string): void
  /** The selected transcript's passive, resident file-evidence reader. */
  readonly mutationEvidence: MutationEvidenceReader | undefined
  hydrateGroup(groupBlockId: string): void
  dismissNotice(scope: string): void
  /** The session's queued recall. It reports the notice of a message that
   *  stays, and it never rejects: a failed recall is reported and `kept`. */
  readonly recallQueued: SessionView["recallQueued"]
  /** Up and a message's Edit control: takes the message `entryId` names, or
   *  the newest one that did not go through, out of the transcript for the
   *  composer to edit and send again. A message that waits for the
   *  connection stays, and this reports why. Local: it never waits on the
   *  runtime. */
  recallLocal(entryId?: string): LocalRecall | undefined
  /** Applies one setting change and reports its outcome, which is also
   *  returned so a surface that shows refusals in place can. */
  applySetting(action: InlineSettingAction): Promise<SettingOutcome>
  /** Reads the auth of the shown chat and of the defaults, the seat, and the settings again now, as for Retry. */
  rereadShown(): Promise<void>
  /** Reads the background work of the shown session again, as for Retry. */
  rereadBackground(): void
  reconnect(): void
  /** Host reach. Each is a no-op that reports nothing when the host lacks the
   *  capability, because the components already hide the control. */
  readonly canOpenFiles: boolean
  /** Opens a file that a row names. `executionCwd` is the directory that the
   *  row's call ran in, which a relative path names; a row without one
   *  resolves in the session's current directory. */
  openFile(path: string, executionCwd: string | undefined): void
  readonly canOpenExternal: boolean
  openExternal(url: string): void
  hasHostCommand(id: string): boolean
  runHostCommand(id: string, ...args: readonly unknown[]): void
}

export interface ClientActionDeps {
  readonly session: SessionView
  readonly connection: RuntimeConnection
  readonly capabilities: HostCapabilities
  /** Puts a message in front of the person. Warnings are failures they can act
   *  on; info explains a successful action or why nothing changed. */
  readonly report: (severity: "info" | "warning", message: string) => void
  /** Captures the placement and opening intent before a runtime invocation. */
  readonly captureSurfaceOpener: CaptureSurfaceOpener
  /** Focuses the prompt. Absent where nothing mounts one. */
  readonly focusPrompt?: () => void
}

/** The actions on a session itself, which every surface that names the
 *  session shows as working. */
const SESSION_ACTIONS = ["close", "stop", "delete", "rename"] as const

export function createClientActions(deps: ClientActionDeps): ClientActions {
  const { session, capabilities } = deps
  const { ledger } = session.workspace
  const { join, track } = ledger
  const commands = capabilities.commands

  const reportFailure = (cause: unknown): void => {
    deps.report("warning", `Flywheel could not complete that action: ${describeFailure(cause)}`)
  }
  /** Runs an action, and says so when it fails. */
  const attempt = async <T>(work: () => Promise<T>, onFailure = reportFailure): Promise<boolean> => {
    try {
      await work()
      return true
    } catch (cause: unknown) {
      onFailure(cause)
      return false
    }
  }

  /** An attempt recorded under `key`, for an action that acts on something. */
  const perform = <T>(key: string, work: () => Promise<T>, onFailure?: (cause: unknown) => void): Promise<boolean> =>
    join(key, () => attempt(work, onFailure))
  let questionReturn: symbol | undefined
  const settleQuestion = async (key: string, send: () => Promise<void>) => {
    const submission = Symbol(key)
    questionReturn = submission
    const accepted = await perform(key, send)
    if (!accepted && questionReturn === submission) questionReturn = undefined
    return accepted
  }
  const mark = async (mutation: Extract<FrontendMutation, { readonly type: "chat.mark_read" | "chat.mark_unread" }>): Promise<void> => {
    const result = await deps.connection.dispatch(mutation)
    if (!result.ok) throw new Error(result.error)
    if (result.notice) deps.report("info", result.notice)
  }
  /** The selected session, for a control that acts on whichever one is open. */
  const selected = () => session.sessionId ?? ""

  /** Resolves once the connection answers again after the request leaves the
   *  current lane, or when it closes. A lane that is up first goes down and
   *  comes back, so the first "connected" seen after leaving it is the answer. */
  const reconnected = (): Promise<void> => new Promise((resolve) => {
    if (deps.connection.state === "closed") {
      resolve()
      return
    }
    let left = deps.connection.state !== "connected"
    const stop = deps.connection.onStateChange((state) => {
      if (state !== "connected" && state !== "closed") {
        left = true
        return
      }
      if (state === "closed" || left) {
        stop()
        resolve()
      }
    })
    deps.connection.reconnect()
  })

  /** One affordance per outcome variant; no branch reads a command id. */
  const present = (outcome: CommandOutcome, openSurface: ReturnType<CaptureSurfaceOpener>): boolean => {
    switch (outcome.kind) {
      case "none":
      case "focus-session": return true
      case "message": deps.report("info", outcome.message); return true
      case "warning":
      case "unavailable": deps.report("warning", outcome.message); return outcome.kind === "warning"
      case "open": openSurface(outcome.surface, outcome.sessionId); return true
      case "stale": deps.report("warning", "Commands changed, try again"); return false
    }
  }

  // Losing a ranking update during a disconnect does not undo the command.
  const recordCommandUse = (name: string) => session.workspace.recordCommandUse(name).catch(() => {})
  const invoke = async (name: string, args: string | undefined, onRefused?: () => void): Promise<boolean> => {
    const placement = session.navigationVersion
    const routing = routeSlashToken(session.workspace.commands, () => session.workspace.commands.builtIn(name))
    const settled = routing.kind === "waiting" ? await routing.settled : routing
    if (settled.kind === "loading") { deps.report("warning", settled.notice); return false }
    if (settled.kind === "unowned") {
      deps.report("warning", offCommandRefusal(session.workspace.commands.offCommands, name) ?? UNKNOWN_COMMAND_NOTICE)
      return false
    }
    const builtIn = settled.route
    if (routing.kind === "waiting" && session.workspace.commands.builtIn(name)?.revision !== builtIn.revision) {
      deps.report("warning", "Commands changed, try again")
      return false
    }
    if (builtIn.opens !== undefined) {
      void recordCommandUse(name)
      deps.captureSurfaceOpener()(builtIn.opens, undefined, {
        ...(builtIn.target === undefined ? {} : { target: builtIn.target }),
        ...(args === undefined || args === "" ? {} : { argument: args }),
        ...(onRefused === undefined ? {} : { onRefused }),
      })
      return true
    }
    // A blank pane is not a request to create a chat. Only join a New chat
    // already in flight, then run under the same key as a tap in that chat.
    if (placement !== session.navigationVersion) { deps.report("warning", "The view changed before the command ran. Try again."); return false }
    let target = session.sessionId
    if (target === undefined && session.opening !== undefined && session.opening.failure === undefined) {
      target = await join(actionKey("new-chat", builtIn.id, args), async () => {
        try {
          const created = await session.newChat()
          if (created !== session.sessionId) { deps.report("warning", "The view changed before the command ran. Try again."); return }
          if (session.workspace.commands.builtIn(name)?.revision !== builtIn.revision) { deps.report("warning", "Commands changed, try again"); return }
          return created
        } catch (cause) { reportFailure(cause); return }
      })
      if (target === undefined) return false
    }
    return join(actionKey("command", target, builtIn.id, args), async () => {
      const openSurface = deps.captureSurfaceOpener()
      void recordCommandUse(name)
      try { return present(await session.invokeCommand(target, builtIn.id, args), openSurface) }
      catch (cause) { reportFailure(cause); return false }
    })
  }

  const placeListeners = new Set<() => void>()
  const chosen = () => { for (const listener of placeListeners) listener() }

  return {
    onPlaceChosen(listener) {
      placeListeners.add(listener)
      return () => { placeListeners.delete(listener) }
    },
    run: perform,
    runInOrder: (queue, key, work, onFailure) => join(key, () => attempt(work, onFailure), queue),
    working: ledger.working,
    send: (text, attachments) => attempt(() => session.send(text, attachments), (cause) => {
      if (cause instanceof DraftKeptRefusal) deps.report("warning", cause.message)
      else reportFailure(cause)
    }),
    runShell: (source, command) => join(actionKey("bash.run"), async () => {
      const connection = deps.connection
      if (connection.state !== "connected") {
        deps.report("warning", "Wait for Flywheel to reconnect, then run the command.")
        return
      }
      try {
        let sessionId = source
        if (source !== session.sessionId) throw new Error("The view changed before the command ran. Try again.")
        if (sessionId === undefined) {
          // Opening a chat survives a lost connection. Permission to launch does not.
          let disconnected = false
          const stop = connection.onStateChange(state => { if (state !== "connected") disconnected = true })
          try { sessionId = await session.newChat() } finally { stop() }
          if (disconnected) throw new Error("The connection changed. Run the command again.")
          if (sessionId !== session.sessionId) throw new Error("The view changed before the command ran. Try again.")
        }
        // The catch below states that the action failed, which holds only
        // before the send. After it, the host can have started the command.
        const result = await connection.dispatch({ type: "bash.run", sessionId, command }).catch(() => undefined)
        if (result === undefined) { deps.report("warning", UNCONFIRMED_SHELL_COMMAND); return }
        if (!result.ok) { deps.report("warning", result.error); return }
        return sessionId
      } catch (cause) { reportFailure(cause); return }
    }),
    interrupt: (targets) => perform(controlActionKey("interrupt", selected(), targets), () => session.interrupt(targets)),
    resume: (targets) => perform(controlActionKey("resume", selected(), targets), async () => {
      const notice = await session.resume(targets)
      if (notice) deps.report("info", notice)
    }),
    stop: (sessionId) => perform(actionKey("stop", sessionId), () => session.stop(sessionId)),
    // Every tap reaches the session, because each tap moves the pane; the
    // session joins the one creation, so this only shows that it works.
    newSession: () => {
      chosen()
      const before = session.sessionId
      const opening = session.openNew()
      if (before !== undefined && session.sessionId === before) deps.focusPrompt?.()
      void perform(actionKey("new-chat"), () => opening)
    },
    selectSession: (sessionId, link) => {
      chosen()
      void attempt(() => session.select(sessionId, link))
    },
    removeSession: (sessionId) => perform(actionKey("delete", sessionId), () => session.workspace.remove(sessionId)),
    closeSession: (sessionId) => perform(actionKey("close", sessionId), () => session.workspace.close(sessionId)),
    renameSession: (sessionId, patch) => {
      const queue = actionKey("rename", sessionId)
      return join(actionKey("rename", sessionId, patch.title, patch.shortTitle), () => session.workspace.rename(sessionId, patch), queue)
    },
    markRead: (sessionId) => perform(actionKey("mark-read", sessionId), () => mark({ type: "chat.mark_read", sessionId })),
    // The account service refuses a mark unread of a chat with nothing to
    // read, and the person hears why the row stayed as it was.
    markUnread: (sessionId) => perform(actionKey("mark-unread", sessionId), () => mark({ type: "chat.mark_unread", sessionId })),
    sessionWorking: (sessionId) => SESSION_ACTIONS.some((action) => ledger.working(actionKey(action, sessionId))),
    loadOlder: () => track(actionKey("load-older", selected()), session.loadOlder().catch((cause: unknown) => {
      reportFailure(cause)
      return false
    })),
    loadNewer: () => track(actionKey("load-newer", selected()), session.loadNewer().catch((cause: unknown) => {
      reportFailure(cause)
      return false
    })),
    loadAround: (blockIndex, signal) => session.loadAround(blockIndex, signal),
    readAhead: (on) => session.readAhead(on),
    searchTranscripts: (request) => session.workspace.searchTranscripts(request),
    projectFiles: async (query, limit) => (await session.workspace.projectFiles({ query, limit })).entries,
    openAround: async (sessionId, id, mode) => {
      chosen()
      try {
        return await session.openAround(sessionId, id, mode)
      } catch (cause) {
        deps.report("warning", `Flywheel could not open that place: ${describeFailure(cause)}`)
        return undefined
      }
    },
    jumpToLatest: () => attempt(async () => { await session.transcript?.jumpToLatest() }),
    compact: () => perform(actionKey("compact", selected()), () => session.compact()),
    invokeCommand: (name, args, onRefused) => {
      void invoke(name.toLowerCase(), args, onRefused).then(
        accepted => { if (!accepted) onRefused?.() },
        (cause: unknown) => { reportFailure(cause); onRefused?.() },
      )
    },
    commandWorking: (sessionId, name, args) => {
      const id = session.workspace.commands.builtIn(name)?.id ?? name
      return ledger.working(actionKey("command", sessionId, id, args)) || (sessionId === undefined && ledger.working(actionKey("new-chat", id, args)))
    },
    recordCommandUse,
    routeSlashCommand: (name) => routeSlashToken(session.workspace.commands, (): SlashOwner | undefined => {
      // The roster itself, not a view built from it, so the answer and the
      // catalog's arrival come from the one source.
      const command = session.workspace.commands.builtIn(name)
      if (command) return { kind: "command", command }
      const refusal = offCommandRefusal(session.workspace.commands.offCommands, name)
      return refusal === undefined ? undefined : { kind: "refused", refusal }
    }),
    questionExplanation: (question, signal) => session.transcript && questionExplanation(session.transcript, question, signal),
    answer: (toolUseId, answers) => settleQuestion(actionKey("answer", toolUseId), () => session.answer(toolUseId, answers)),
    cancelQuestion: (toolUseId) => settleQuestion(actionKey("skip", toolUseId), () => session.cancelQuestion(toolUseId)),
    takeQuestionReturn() {
      const owed = questionReturn !== undefined
      questionReturn = undefined
      return owed
    },
    terminateBackground: (sessionId, toolUseId) => perform(actionKey("stop-tool", toolUseId), () => session.terminateBackground(sessionId, toolUseId)),
    detachBash: (toolUseId) => perform(actionKey("detach", toolUseId), () => session.detachBash(toolUseId)),
    hydrateBody: (blockId) => attempt(async () => { await session.transcript?.hydrateBody(blockId) }),
    get mutationEvidence() { return session.transcript?.mutationEvidence },
    hydrateGroup: (groupBlockId) => attempt(async () => { await session.transcript?.hydrateGroup(groupBlockId) }),
    dismissNotice: (scope) => {
      const sessionId = session.sessionId
      void perform(actionKey("dismiss-notice", sessionId, scope), () => session.dismissNotice(sessionId, scope))
    },
    recallLocal: (entryId) => {
      const recalled = session.recallLocal(entryId)
      if (recalled?.kind === "waiting") deps.report("info", recalled.notice)
      return recalled
    },
    recallQueued: () => {
      const say = <Recall extends QueuedRecall>(recall: Recall): Recall => {
        if (recall.kind === "kept" && recall.notice !== undefined) deps.report("info", recall.notice)
        return recall
      }
      const key = actionKey("recall-queued", selected())
      const recall = async (answer: Promise<QueuedRecall>): Promise<QueuedRecall> => {
        try {
          return say(await answer)
        } catch (cause) {
          deps.report("warning", `Flywheel could not recall the queued message: ${describeFailure(cause)}`)
          return { kind: "kept" }
        }
      }
      if (ledger.has(key)) return join(key, async () => recall(Promise.resolve(session.recallQueued())))
      const answer = session.recallQueued()
      return answer instanceof Promise ? join(key, () => recall(answer)) : say(answer)
    },
    rereadShown: async () => {
      const { sessionId, workspace } = session
      const defaults = { kind: "defaults" } as const
      await Promise.all([
        workspace.refreshAuth(sessionId === undefined ? defaults : { kind: "defaults-and-session", sessionId }),
        workspace.refreshSettings(sessionId === undefined ? defaults : { kind: "session", sessionId }),
      ])
    },
    rereadBackground: () => { session.rereadBackground() },
    applySetting(action) {
      const keys = ({ settings, seat }: SettingsTarget) => settingKeys(action, settings?.value, seat?.value)
      const { row, write } = keys(settingsTargetOf(session))
      const sessionId = session.sessionId
      const scope = action.kind === "set-profile" ? action.scope
        : action.kind === "set-project-profile" || sessionId === undefined ? { kind: "defaults" } as const
        : { kind: "session", sessionId } as const
      return join(write, async () => {
        let outcome: SettingOutcome
        try {
          // Read what the preceding write left, but never take a new tab's
          // target. Request desktop permission inside the tap before awaiting.
          const permission = desktopPermissionRefusal(action, session.workspace.desktopNotifier)
          const refusal = permission && await permission
          const target = settingsTargetOf(session)
          outcome = refusal ?? (write === keys(target).write
            ? await applyInlineSetting(deps.connection, action, target, session.workspace.update?.autoInstall)
            : { kind: "notice", severity: "warning", message: "The setting's target changed. Check the selected session and profile before trying again." })
        } catch (cause) {
          outcome = { kind: "notice", severity: "warning", message: `Flywheel did not change that setting: ${describeFailure(cause)}` }
        }
        if (outcome.kind === "notice") deps.report(outcome.severity, outcome.message)
        else if (outcome.warning !== undefined) deps.report("warning", outcome.warning)
        await Promise.all([
          session.workspace.refreshSettings(scope),
          action.kind === "set-profile" || action.kind === "set-project-profile" ? session.workspace.refreshAuth(scope) : undefined,
        ])
        return outcome
      }, row)
    },
    reconnect: () => perform(actionKey("reconnect"), () => {
      if (projectReleased(deps.connection.health) && commands?.has("flywheel.reconnect")) return commands.run("flywheel.reconnect")
      return reconnected()
    }),
    canOpenFiles: capabilities.openFile !== undefined,
    openFile(path, executionCwd) {
      // Paths in a transcript are relative to the directory that their call
      // ran in, and the runtime is the authority on that directory
      // (ARCH-DIRECTORIES-007). The host contains the path under it before
      // touching the filesystem.
      const base = executionCwd ?? session.executionCwd
      if (base === undefined) return
      if (capabilities.openFile) attempt(() => capabilities.openFile!(path, base))
    },
    canOpenExternal: capabilities.openExternal !== undefined,
    openExternal(url) {
      if (capabilities.openExternal) attempt(() => capabilities.openExternal!(url))
    },
    hasHostCommand: (id) => commands?.has(id) ?? false,
    runHostCommand(id, ...args) {
      if (commands?.has(id)) attempt(() => commands.run(id, ...args))
    },
  }
}
