import { mock, spyOn } from "bun:test"
import { createSignal } from "solid-js"
import { selectNeedsYou } from "../../../../src/protocol/client/session/needs-you.js"
import type { UnreadChatsView } from "../../../../src/protocol/session/unread-protocol-types.js"
import type { StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import type { RuntimeClient, SessionCatalogError, SessionCatalogRow } from "../../../../src/protocol/runtime/app-service-types.js"
import type { FrontendWorkflowView } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { createShellState, type ShellSignals } from "../../../../src/tui/hooks/state/shell-state.js"
import { createModalStack } from "../../../../src/tui/components/modal-stack.js"
import { createTerminalChats } from "../../../../src/tui/shell/terminal/terminal-chats.js"
import { commandRowText } from "../../../../src/tui/modals/session-picker/picker-helpers.js"
import type { SessionModalDeps } from "../../../../src/tui/hooks/overlays/modals/session/use-session-modal-types.js"
import { useSessionModal } from "../../../../src/tui/hooks/overlays/modals/session/use-session-modal.js"
import { createKeymap } from "../../../../src/tui/terminal/keymap/keymap.js"
import type { CopyOutcome } from "../../../../src/tui/terminal/clipboard.js"
import { fakeLanes } from "../../../helpers/fake-lanes.js"
import { runtimeDispatch, runtimeQuery, type QueryAnswer } from "../../../helpers/runtime-dispatch.js"
import { onePlace } from "../../../helpers/terminal-places.js"

export const mockClipboardCopy = mock(async (_text: string): Promise<CopyOutcome> => "clipboard")

type LoadingCatalogRow = Extract<SessionCatalogRow, { readonly totalsLoading: true }>

export function session(overrides: Partial<Omit<LoadingCatalogRow, "totalsLoading">> & { id: string }): SessionCatalogRow {
  return {
    kind: "chat",
    title: overrides.id,
    executionCwd: "/scratch/flywheel-test",
    lifecycleState: "inactive",
    notices: [],
    inputMode: { kind: "chat" },
    lastUpdated: "2026-05-22T00:00:00.000Z",
    totalsLoading: true,
    ...overrides,
  }
}

interface QueueViews {
  [sessionId: string]: FrontendWorkflowView | undefined
}

export function createSignals(
  _queueViews: QueueViews = {},
  foregroundIdValue?: string,
): ShellSignals {
  const [foregroundId, setForegroundId] = createSignal<string | undefined>(foregroundIdValue)
  const { signals } = createShellState({
    appService: {
      query: async () => { throw new Error("unexpected shell query") },
      dispatch: async () => { throw new Error("unexpected shell mutation") },
      subscribe: () => () => {},
      ...fakeLanes().client,
    },
    runtimeConfig: { view: () => undefined, settlePublication: async () => false },
    now: () => Date.parse("2026-05-22T00:10:00.000Z"),
    projectRoot: "/scratch/flywheel-test",
    place: onePlace().place,
    showToast: () => {},
  })
  return {
    ...signals,
    // The fake runtime opens no lane, so the unread set is never read: the
    // list orders every chat by its own times, as after a failed read.
    chatTurns: () => undefined,
    foregroundId,
    setForegroundId,
  }
}

function createAppService(dispatch?: (command: { type: string; sessionId?: string }) => Promise<{ ok: true } | { ok: false; error: string }>, chatSearch?: QueryAnswer<"chatSearch">) {
  const accept = async () => ({ ok: true as const })
  const answer = dispatch ?? accept
  const answerQuery = runtimeQuery({ chatSearch: chatSearch ?? (async () => ({ chats: [] })) })
  // The abort signal of each query, in order, so a test can see which searches were cancelled.
  const querySignals: (AbortSignal | undefined)[] = []
  const query: RuntimeClient["query"] = (request, options) => {
    querySignals.push(options?.signal)
    return answerQuery(request)
  }
  const appService = { dispatch: runtimeDispatch({
    "workflow.interrupt": async () => ({ kind: "interrupt", interrupted: true }),
    "workflow.resume": accept, "chat.resume": answer, "chat.interrupt": accept,
    "session.delete": answer, "session.rename": answer, "session.close": answer,
    "chat.mark_read": answer, "chat.mark_unread": answer,
  }), query }
  spyOn(appService, "dispatch")
  return { appService, querySignals }
}

export const LIST_PROJECT = "/scratch/flywheel-test"

/** The Sessions list of a terminal with one project, which answers from its
 *  own connection, as a terminal on another machine does. */
export function createModal(options: {
  sessions: readonly SessionCatalogRow[]
  errors?: readonly SessionCatalogError[]
  foregroundId?: string
  now?: () => number
  /** The project's sessions that wait on a question, oldest question first. */
  waitingSessions?: readonly string[]
  /** The project's stopped unread chats and chats with unread messages. */
  unreadChats?: () => UnreadChatsView | undefined
  /** The status of each session that the row's dot reads; none when absent. */
  statusView?: (sessionId: string) => StatusView | undefined
  openChat?: SessionModalDeps["openChat"]
  offers?: SessionModalDeps["offers"]
  lastChat?: () => void
  nextNeedsYou?: () => void
  removeTab?: SessionModalDeps["removeTab"]
  closeChat?: (project: string, sessionId: string) => Promise<void>
  dispatch?: (command: { type: string; sessionId?: string }) => Promise<{ ok: true } | { ok: false; error: string }>
  showToast?: (opts: { message: string; variant: "info" | "warning" | "error" | "success"; duration?: number }) => void
  /** The runtime's answer to a search of chat messages; none found when absent. */
  chatSearch?: QueryAnswer<"chatSearch">
}) {
  const modals = createModalStack()
  const { appService, querySignals } = createAppService(options.dispatch, options.chatSearch)
  // The terminal closes the list once the chat is in front.
  const openChat = mock(options.openChat ?? (async () => { modals.clear() }))
  const openById = mock(async (_id: string) => {})
  const closeChat = mock(options.closeChat ?? (async () => {}))
  const removeTab = mock(options.removeTab ?? (() => {}))
  const showToast = options.showToast ?? mock(() => {})
  const waiting = { sessions: (options.waitingSessions ?? []).map((sessionId, index) => ({ sessionId, openedAt: index })) }
  // Every chat that the sets name is listed here, so the fixture never reads
  // the catalog that the tests count reads of.
  const needsYou = () => {
    const unread = options.unreadChats?.()
    const listed = [...waiting.sessions, ...(unread?.stopped ?? [])].map((chat) => ({ id: chat.sessionId })).concat((unread?.unread ?? []).map((id) => ({ id })))
    return selectNeedsYou({ waiting, unread, listed })
  }
  const signals = {
    listedSessions: () => options.sessions, sessionRow: (id: string) => options.sessions.find((row) => row.id === id), hiddenSessions: () => new Set<string>(), sessionCatalogErrors: () => options.errors ?? [], sessionCount: () => 0,
    needsYou, chatTurns: () => options.unreadChats?.()?.turns, statusView: options.statusView ?? (() => undefined), catalogReady: () => true,
  }
  const hook = useSessionModal({
    openDecisionInbox: () => {},
    ...(options.offers ? { offers: options.offers } : {}),
    userDataRoot: "/scratch/account",
    modal: modals,
    keys: { resolve: createKeymap().keymap.resolve, closingArrow: () => "left", lastChat: options.lastChat ?? (() => {}), nextNeedsYou: options.nextNeedsYou ?? (() => {}) },
    now: options.now ?? (() => Date.parse("2026-05-22T00:10:00.000Z")),
    chats: createTerminalChats({ feed: undefined, connected: () => [{ id: LIST_PROJECT, projectRoot: LIST_PROJECT, name: "flywheel-test", view: () => ({ signals }) }], ready: () => false }),
    connected: () => new Map([[LIST_PROJECT, signals]]),
    connections: { client: () => ({ ...fakeLanes().client, ...appService, subscribe: () => () => {}, close: async () => {} }), look: () => undefined, keep: () => {}, release: () => {} },
    front: () => ({ project: LIST_PROJECT, sessionId: options.foregroundId }),
    tabs: () => [],
    openChat, openById, closeChat, removeTab, newChat: async () => {}, joinWaiting: () => { throw new Error("no waiting chats in this test") },
    toastAbout: () => showToast,
    showToast,
    clipboard: { copy: mockClipboardCopy, readImage: async () => null },
  }, 0)
  return { hook, modals, appService, querySignals, openChat, openById, closeChat, removeTab }
}

/** The row of a session, whichever kind it is. */
export function rowOf(hook: ReturnType<typeof useSessionModal>, sessionId: string) {
  return hook.sessionModalResult().rows.findIndex((row) => (row.kind === "session" || row.kind === "found") && row.chat.id === sessionId)
}

/** Press ctrl with a letter, as a terminal reports it. */
export function pressCtrl(modals: { input(evt: { name: string; ctrl?: boolean; sequence?: string }): boolean }, letter: string): void {
  modals.input({ name: letter, ctrl: true, sequence: String.fromCharCode(letter.charCodeAt(0) - 96) })
}

export function rowLabels(hook: ReturnType<typeof useSessionModal>): string[] {
  return hook.sessionModalResult().rows.map((row) => {
    switch (row.kind) {
      case "header": return [row.label, row.path].filter(Boolean).join("  ")
      case "note": return row.text
      case "reading": return `reading ${row.what}`
      case "corrupt": return `corrupt:${row.sessionId}`
      case "found": return `found:${row.chat.id}`
      case "session": return row.chat.id
      default: return commandRowText(row)
    }
  })
}
