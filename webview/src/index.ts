import { render } from "solid-js/web"

import { createRuntimeConnection } from "../../src/protocol/client/runtime/connection.js"
import { HOST_CONTRACT_VERSION } from "../../src/protocol/client/host/host-contract.js"
import { App } from "./app/app.js"
import { createHistoryPlaces } from "./client/session/navigation/history-place.js"
import { WEB_MODULES } from "./modules.js"
import { createClientActions } from "./client/actions.js"
import { browserReadingStorages, createReadingPlaces } from "./client/reading/reading-place.js"
import { writeShownChat } from "./client/reading/shown-chat.js"
import { createWorkspace } from "./client/session/client-workspace.js"
import { observeInputDiagnostics } from "./client/input/input-diagnostics.js"
import { installTouchActivation } from "./client/input/touch-activation.js"
import type { ClientCommand } from "../../src/protocol/client/host/host-contract.js"
import type { CaptureSurfaceOpener } from "../../src/protocol/client/commands/surface-presentation.js"
import type { ClientHandle, ClientHost } from "./host.js"
import { createPromptOwner } from "./app/composer/prompt-owner.js"
import type { InputReloadCheckpoint, InputReloadStorage } from "./client/input/input-reload-checkpoint.js"
import { browserInputReloadStorage } from "./client/input/input-reload-storage.js"
import { createInputReload, NewChatInputPending } from "./client/input/input-reload.js"
import { createInputAdmission, createInputFocus } from "./client/input/input-reload-dom.js"
import { createChildPanel } from "./app/child-panel/child-panel.js"
import { prepareDocumentReplacement } from "./client/input/prepare-document-replacement.js"

/** Mounts the client into `root` and returns the handle a host drives.
 *
 *  This is the one entry a host calls. The connection is built from the host's
 *  transport layer, the workspace and its one view are built over the connection,
 *  and the app renders from the view; disposing the handle unwinds all three. */
export function mountClient(root: HTMLElement, host: ClientHost): ClientHandle {
  const scope = () => typeof host.inputScope === "function" ? host.inputScope() : host.inputScope ?? location.origin
  const storage = host.inputStorage ?? browserInputReloadStorage(scope)
  let mounted: ClientHandle | undefined
  let disposed = false
  const commands: ClientCommand[] = []
  const exit = (checkpoint: InputReloadCheckpoint): void => {
    mounted?.dispose()
    const stage = document.createElement("main")
    stage.className = "client stage stage-starting"
    const button = document.createElement("button")
    button.className = "primary"
    button.textContent = "Reopen Flywheel"
    const reopen = () => {
      mounted?.dispose()
      // The host's opening address was a one-time request. Resume the
      // session the person left, not the one the original link named.
      mounted = mountLoadedClient(root, { ...host, initialSessionId: undefined, initialAtNewest: undefined, initialAccountTarget: undefined }, scope, storage, checkpoint, exit)
    }
    button.addEventListener("click", reopen)
    stage.append(button)
    root.replaceChildren(stage)
    mounted = {
      command(command) {
        // Background liveness checks must not undo Exit. A host action
        // such as opening a notification is an explicit request to return.
        if (command.type === "ensureConnected") return
        reopen()
        mounted?.command(command)
      },
      // Exit has saved the input already.
      async leaveProject(commit) { commit() },
      dispose() {
        button.removeEventListener("click", reopen)
        root.replaceChildren()
      },
    }
    host.onSummary?.({
      ready: false, health: { kind: "healthy" }, busy: false, activity: undefined, budget: undefined,
      sessionId: undefined, rootSessionId: undefined, sessionTitle: undefined, executionCwd: undefined,
      hasUsableProvider: false, providers: [],
    })
    button.focus()
  }
  void storage.load().then((bytes) => {
    if (disposed) return
    mounted = mountLoadedClient(root, host, scope, storage, bytes, exit)
    for (const command of commands.splice(0)) mounted.command(command)
  }, () => {
    if (!disposed) root.textContent = "Flywheel could not restore this client's saved input. The saved data was kept. Reload this page to try again."
  })
  const onPageHide = (): void => { handle.dispose() }
  if (host.capabilities.releaseOnPageHide === true) addEventListener("pagehide", onPageHide)
  const handle: ClientHandle = {
    command(command) {
      if (disposed) return
      if (mounted) mounted.command(command)
      else commands.push(command)
    },
    async leaveProject(commit) {
      if (disposed) return
      if (mounted) await mounted.leaveProject(commit)
      else commit()
    },
    dispose() {
      disposed = true
      removeEventListener("pagehide", onPageHide)
      mounted?.dispose()
      mounted = undefined
      commands.length = 0
    },
  }
  return handle
}

function mountLoadedClient(root: HTMLElement, host: ClientHost, scope: () => string, storage: InputReloadStorage, checkpoint: InputReloadCheckpoint | undefined, exit: (saved: InputReloadCheckpoint) => void): ClientHandle {
  const diagnostic = host.onDiagnostic ?? (() => {})
  if (host.hostContract !== undefined && !(host.hostContract >= HOST_CONTRACT_VERSION)) {
    root.textContent = "This host is older than the client Flywheel serves. Update the host to continue."
    diagnostic(`the host offers contract ${host.hostContract}; this client needs ${HOST_CONTRACT_VERSION}`)
    return { command() {}, async leaveProject(commit) { commit() }, dispose() { root.textContent = "" } }
  }
  // A runtime that refuses this build is answered by loading the client again
  // through the host, and the next mount opens on the same place, so the
  // reload shows as nothing but the page drawing again where it was.
  const readingPlaces = createReadingPlaces({
    ...browserReadingStorages(), adopted: checkpoint?.reading, onDiagnostic: diagnostic,
    scope: host.surface === "phone" ? scope : undefined,
  })
  // A host that reaches several projects names the chat its page starts on.
  // The chat this tab read last can be one of another project there.
  const reopened = readingPlaces.handedOver ?? (host.capabilities.remote === undefined ? readingPlaces.lastRead : undefined)
  // New, search and a row control arrive over the list. Activating a
  // previous session here can mark the very chat being marked unread.
  const overList = host.initialAccountTarget !== undefined && host.initialSessionId === undefined
  const initialSessionId = overList ? undefined : host.initialSessionId ?? (checkpoint?.composer === undefined ? reopened : checkpoint.composer.sessionId)
  // The first read asks for the place, so a page that opens at the newest
  // output follows it from the start.
  if (host.initialAtNewest && host.initialSessionId !== undefined) readingPlaces.keep(host.initialSessionId, { following: true })
  let shownSession = () => initialSessionId
  const admission = createInputAdmission(root)
  const focus = createInputFocus(root, checkpoint?.focus)
  const replacementLifetime = new AbortController()
  const prompts = createPromptOwner()
  /** Whether the page has shown the input that it took over. Until then the
   *  stored checkpoint stays, and its session is the one to open again. */
  let composerShown = false
  const restored = checkpoint?.composer
  const hadCheckpoint = checkpoint !== undefined
  const replacement = host.capabilities.replacement ?? {
    prepare: (signal: AbortSignal, progress: () => void) => prepareDocumentReplacement(location.href, signal, progress),
    async commit() { location.reload() },
  }
  let replacementFailure: { readonly stack: HTMLElement; readonly toast: HTMLElement } | undefined
  const reportReplacement = (message: string) => {
    if (replacementFailure === undefined) {
      const stack = document.createElement("div")
      stack.className = "toasts"
      const toast = document.createElement("div")
      toast.className = "toast toast-warning"
      toast.setAttribute("role", "alert")
      stack.append(toast)
      root.append(stack)
      replacementFailure = { stack, toast }
    }
    replacementFailure.toast.textContent = message
  }
  const reload = createInputReload({
    signal: replacementLifetime.signal,
    visible: () => document.visibilityState !== "hidden",
    prepare: replacement.prepare,
    settled: async () => { await workspace.drafts.settled(); await admission.settled() },
    capture: (exiting) => {
      const waiting = workspace.newChatInput
      if (waiting.length > 0 && (!exiting || connection.state === "connected")) throw new NewChatInputPending()
      const outbox = workspace.unsent()
      const shown = shownSession()
      const openedFrom = session.sessionId === undefined ? checkpoint?.openedFrom : session.destination.openedFrom
      return {
        version: 1, scope: scope(),
        ...(composerShown || restored !== undefined || waiting.length > 0
          ? { composer: workspace.drafts.capture(composerShown ? session.sessionId : restored?.sessionId, waiting) } : {}),
        ...(openedFrom === undefined ? {} : { openedFrom }),
        ...openPanels(),
        reading: shown === undefined ? undefined : readingPlaces.of(shown) ?? { sessionId: shown, following: true, open: [] },
        focus: focus.capture(),
        ...(outbox.length === 0 ? {} : { outbox }),
      }
    },
    save: (value) => storage.save(value),
    hold: admission.hold,
    commit: replacement.commit,
    report: reportReplacement,
    // A first message that the saved checkpoint keeps as a draft can still go out from this page.
    stayed: () => { stored = undefined; keepOutbox() },
    recovered: () => {
      replacementFailure?.stack.remove()
      replacementFailure = undefined
    },
  })
  const build = { onDiagnostic: diagnostic, ...(host.clientIdentity === undefined ? {} : { clientIdentity: host.clientIdentity }) }
  const connection = createRuntimeConnection({
    socket: host.socket,
    ...build,
    ...(host.capabilities.ensureRuntime === undefined ? {} : { ensureRuntime: host.capabilities.ensureRuntime }),
    onClientMismatch: () => { void reload.replace() },
  })
  host.onRuntimeOpening?.(connection.opening)
  host.onProjectRelease?.(() => {
    if (connection.health.kind === "faulted") connection.fault("Project released", { kind: "project-released" })
  })
  const stopTouchActivation = installTouchActivation(root)
  const historyPlaces = createHistoryPlaces(history, checkpoint && { sessionId: checkpoint.composer?.sessionId, openedFrom: checkpoint.openedFrom })
  const workspace = createWorkspace({
    connection,
    // Only a client that pages both ways can start inside the history.
    initialBlockIndex(sessionId) {
      if (host.capabilities.remote === undefined) return undefined
      const place = readingPlaces.of(sessionId)
      return place?.following === false ? place.top?.index : undefined
    },
    unsent: checkpoint?.outbox ?? [],
    drafts: restored,
    onDiagnostic: diagnostic,
  })
  const session = workspace.openView({
    initialNewChat: overList || (host.initialSessionId === undefined && checkpoint?.composer !== undefined && checkpoint.composer.sessionId === undefined),
    recordedWayBack: historyPlaces.recorded,
    reuseHistoryEntry: historyPlaces.reuse,
    ...(initialSessionId === undefined ? {} : { initialSessionId }),
  })
  shownSession = () => session.sessionId ?? initialSessionId
  const panel = createChildPanel({ center: session, prompts, history, saved: checkpoint?.panels })
  const openPanels = (): Pick<InputReloadCheckpoint, "panels"> => { const panels = panel.capture(); return Object.keys(panels).length === 0 ? {} : { panels } }
  const commandListeners = new Set<(command: ClientCommand) => void>()
  const reports = new Set<(severity: "info" | "warning", message: string) => void>()
  const surfaceOpeners = new Set<CaptureSurfaceOpener>()
  const actions = createClientActions({
    session,
    connection,
    capabilities: host.capabilities,
    report: (severity, message) => {
      for (const listener of reports) listener(severity, message)
    },
    focusPrompt: () => prompts.prompt()?.focus(),
    captureSurfaceOpener: () => {
      const openers = [...surfaceOpeners].map((capture) => capture())
      return (surface, sessionId, opening) => { for (const open of openers) open(surface, sessionId, opening) }
    },
  })

  // A page coming back to the foreground has usually had its socket closed
  // behind it, with or without a close event. The connection decides from the
  // lane's own evidence whether to reattach or leave a healthy lane alone. A
  // refused build can never reattach, so its replacement continues here.
  const onVisible = () => {
    if (document.visibilityState !== "visible") return
    connection.resume()
    reload.foreground()
  }
  document.addEventListener("visibilitychange", onVisible)

  // The checkpoint carries the messages on their way to the next page
  // however this one goes away: a reload for a newer client, which saves the
  // whole checkpoint, but also a person's reload, a tab closed and opened
  // again, or a page the browser discards. Those run no code the page can
  // rely on, and the store is asynchronous, so the store follows the outbox
  // while the page lives. Browser departure adds the composer's drafts to
  // that record, including if a send settles before the page finally hides.
  // A replacement instead owns the store, since its own checkpoint
  // carries the outbox. `stored` names the outbox the store holds, by
  // destination and identity, or is undefined while the store may hold
  // something else, such as the checkpoint this page restored.
  let stored: string | undefined = hadCheckpoint ? undefined : ""
  let focusAdopted = false
  let departing = false
  const keepOutbox = (): void => {
    if ((hadCheckpoint && ((restored !== undefined && !composerShown) || !focusAdopted)) || reload.replacing) return
    const outbox = workspace.unsent()
    const revision = outbox.map((entry) => `${entry.sessionId}/${entry.id}`).join(" ")
    if (revision === stored) return
    const adopted = !departing && stored === undefined && hadCheckpoint
    stored = revision
    const draft = departing ? workspace.drafts.capture(session.sessionId) : undefined
    // A person's reload brings the keyboard back, except on a phone, where a focused field waits for a tap anyway.
    const kept = draft && host.surface !== "phone" ? focus.capture() : undefined
    const write = outbox.length === 0 && !draft ? storage.consume() : storage.save({
      version: 1, scope: scope(),
      ...(draft ? { composer: draft, ...openPanels() } : {}),
      ...(kept ? { focus: kept } : {}),
      ...(outbox.length === 0 ? {} : { outbox }),
    })
    void write.catch((cause: unknown) => {
      // The next change writes again, whatever this write left.
      if (stored === revision) stored = undefined
      if (adopted) reportReplacement("Flywheel restored your input but could not remove its saved checkpoint.")
      else diagnostic("the input could not be saved for the next page", cause)
    })
  }
  const leaveProject = (commit: () => void, cancelled?: AbortSignal): Promise<void> => reload.replace(() => {
    // The page can outlive a navigation that `commit` starts. A connection that
    // returns meanwhile must not send a message that is now saved as a draft.
    if (workspace.newChatInput.length > 0) void connection.close()
    commit()
  }, cancelled)
  const { account } = host.capabilities
  const unmount = render(() => App({
    host,
    connectPreview: account?.preview && (async (projectId) => createRuntimeConnection({ socket: await account.preview!(projectId), ...build })),
    exit: () => { void reload.replace(exit) },
    leaveProject,
    modules: WEB_MODULES,
    session,
    connection,
    actions,
    panel,
    readingPlaces,
    onShownChat: (sessionId) => writeShownChat(scope(), sessionId),
    prompts,
    onComposer: () => { composerShown = true; keepOutbox() },
    onCommand: (listener) => {
      commandListeners.add(listener)
      return () => commandListeners.delete(listener)
    },
    onReport: (listener) => {
      reports.add(listener)
      return () => reports.delete(listener)
    },
    onCaptureSurfaceOpener: (listener) => {
      surfaceOpeners.add(listener)
      return () => surfaceOpeners.delete(listener)
    },
  }), root)
  focus.adopt()
  focusAdopted = true
  keepOutbox()
  const stopKeepingOutbox = workspace.submissions.subscribe(keepOutbox)
  // A write that failed, or a change that a cancelled replacement held back,
  // is saved at the next change of the view.
  const stopRetryingOutbox = session.onChange(keepOutbox)
  // Browser navigation bypasses leaveProject. Start the write before the
  // document goes away: IndexedDB can drop a transaction begun at pagehide.
  // Keep pagehide as the last chance for hosts that skip beforeunload.
  const keepDraft = (event?: Event): void => {
    if (!composerShown || reload.replacing) return
    if (!departing || event?.type === "beforeunload") stored = undefined
    departing = true
    keepOutbox()
  }
  const keepsDraft = host.surface !== undefined && host.surface !== "editor"
  if (keepsDraft) {
    addEventListener("beforeunload", keepDraft)
    addEventListener("pagehide", keepDraft, true)
  }
  // After the app and its host, which write the entry of the session they show.
  panel.follow()
  const stopKeepingPlace = session.onChange(() => { historyPlaces.keep(session); panel.follow() })

  const stopInputDiagnostics = observeInputDiagnostics(root, {
    sessionId: () => session.sessionId,
    connection: () => connection.state,
    report: connection.reportDiagnostic,
  })

  return {
    command(command) {
      if (admission.held) return
      // The connection owns lane liveness, the same as for a page that comes
      // back to the foreground, so this command never reaches the app.
      if (command.type === "ensureConnected") {
        connection.resume()
        return
      }
      focus.dispose()
      for (const listener of commandListeners) listener(command)
    },
    leaveProject,
    dispose() {
      // No choice of the person announces some ends of a project: its machine
      // stops tracking it, or is forgotten or paired again. The draft is then
      // saved as it stands. A host that releases at pagehide has just saved.
      // Any other can have been hidden and shown again since its last save.
      if (keepsDraft && host.capabilities.releaseOnPageHide !== true) {
        departing = false
        keepDraft()
      }
      replacementLifetime.abort()
      removeEventListener("beforeunload", keepDraft)
      removeEventListener("pagehide", keepDraft, true)
      admission.dispose()
      focus.dispose()
      stopTouchActivation()
      stopInputDiagnostics()
      document.removeEventListener("visibilitychange", onVisible)
      stopKeepingOutbox()
      stopRetryingOutbox()
      stopKeepingPlace()
      unmount()
      panel.dispose()
      workspace.dispose()
      void connection.close()
    },
  }
}
