import { createMemo, createSignal, onCleanup, type Accessor } from "solid-js"

import type { AccountFeedReader, ConnectAccountFeed, FeedChatChange, FeedProjectChats } from "../../../protocol/client/session/account-feed-reader.js"
import { needGroups, needKind, type NeedingChat, type NeedingChats } from "../../../protocol/client/session/needing-chats.js"
import type { NeedsYou } from "../../../protocol/client/session/needs-you.js"
import { latestTurnAt } from "../../../protocol/client/session/session-list-groups.js"
import type { AccountFeedChat } from "../../../protocol/rpc/account-feed.js"
import type { ForgetProjectOutcome } from "../../../protocol/runtime/account-attach.js"
import type { RuntimeClient, SessionCatalogRow } from "../../../protocol/runtime/app-service-types.js"
import { isWorkingStatus } from "../../../protocol/session/status-protocol-types.js"
import type { ShellSignals } from "../../hooks/state/shell-state.js"
import { startWhenReady } from "../../hooks/state/start-when-ready.js"

/** Reads of a project that is open now. They open no project, hold none open, and count as no use of one. */
export interface ProjectLook {
  readonly query: RuntimeClient["query"]
  /** Ends the look after its calls in flight. */
  readonly release: () => Promise<void>
}

/** What a terminal on this machine reaches of the account beside the projects that it uses. */
export interface TerminalFeed {
  readonly connect: ConnectAccountFeed
  /** Looks at a project of the feed. Its reads fail when the project is not open. */
  readonly look: (project: Pick<FeedProjectChats, "id" | "root">) => ProjectLook
  /** Saves an account preset without opening the project. Rejects on refusal. */
  readonly setProjectColor: (project: string, slot: number) => Promise<void>
  /** Removes a project from the known projects. */
  readonly forget: (project: string) => Promise<ForgetProjectOutcome>
}

/** What the chats read of a project that this terminal is connected to. */
interface ConnectedProject {
  /** Names the project as the account feed does. */
  readonly id: string
  readonly projectRoot: string
  readonly name: string
  readonly view: Accessor<{ readonly signals: ConnectedSignals } | undefined>
}
type ConnectedSignals = Pick<ShellSignals, "listedSessions" | "sessionRow" | "needsYou" | "chatTurns" | "statusView" | "catalogReady">

/** The chats that need the person in one project. */
export type ProjectNeeds = Pick<FeedProjectChats, "id" | "needing">
const NO_ONE: NeedingChats = { groups: [], count: 0, first: undefined, has: () => false, get: () => undefined, from: () => undefined }

/** The one source of the chats of every project of this terminal, which the
 *  Sessions list, the attention count, the pages, and the program status read
 *  (ARCH-PROTOCOL-071). On this machine it is the account feed. A connected
 *  project that the feed does not list yet, and the one project of a terminal
 *  on another machine, state the same value from their own connection. */
export function createTerminalChats(deps: {
  readonly feed: TerminalFeed | undefined
  readonly connected: Accessor<readonly ConnectedProject[]>
  /** True once the first frame is drawn and the project in front has settled. */
  readonly ready: Accessor<boolean>
}) {
  const [listed, setListed] = createSignal<readonly FeedProjectChats[]>([])
  const observers = new Set<(changes: readonly FeedChatChange[]) => void>()
  let reader: AccountFeedReader | undefined
  let closed = false
  const close = (): void => {
    closed = true
    reader?.close()
  }
  onCleanup(close)

  async function follow({ connect }: TerminalFeed): Promise<void> {
    // The feed decoder loads here, so no start evaluates it before its first frame.
    const { createAccountFeedReader } = await import("../../../protocol/client/session/account-feed-reader.js")
    if (closed) return
    const opened = createAccountFeedReader({ connect })
    reader = opened
    opened.subscribe((changes) => {
      setListed(opened.projects())
      if (changes.length > 0) for (const observer of observers) observer(changes)
    })
  }
  const { feed } = deps
  if (feed) startWhenReady(deps.ready, () => { void follow(feed) })

  const byId = createMemo(() => new Map(listed().map((project) => [project.id, project])))
  // The connected projects that answer for themselves. Their set changes with
  // the first list of a project, never with a chat.
  const unlisted = createMemo<readonly ConnectedProject[]>(
    () => deps.connected().filter((project) => (byId().get(project.id)?.chats.kind ?? "reading") === "reading"),
    [], { equals: (before, after) => before.length === after.length && before.every((project, index) => project === after[index]) },
  )

  function fromConnection(project: ConnectedProject): FeedProjectChats {
    const { id, projectRoot: root, name } = project
    const signals = project.view()?.signals
    const known = byId().get(id) ?? { id, root, label: name, lastUsedAt: 0, state: { kind: "open" as const }, attended: true }
    if (signals === undefined) return { ...known, chats: { kind: "reading" }, listed: [], listedCount: 0, needing: NO_ONE }
    const chats = connectedChats(signals, signals.listedSessions())
    return { ...known, chats: { kind: signals.catalogReady() ? "listed" : "reading" }, listed: chats, listedCount: chats.length, needing: connectedNeeds(signals) }
  }

  function needsFromConnection({ id, view }: ConnectedProject): ProjectNeeds {
    const signals = view()?.signals
    return { id, needing: signals === undefined ? NO_ONE : connectedNeeds(signals) }
  }

  const feedOnly = (): FeedProjectChats[] => {
    const own = new Set(unlisted().map((project) => project.id))
    return listed().filter((project) => !own.has(project.id))
  }

  // Kept apart, so a change of the feed never reads a connection again.
  const feedNeeds = createMemo<readonly ProjectNeeds[]>(feedOnly, [], {
    equals: (before, after) => before.length === after.length && before.every(({ id, needing }, index) => id === after[index]?.id && needing === after[index].needing),
  })
  const connectionNeeds = createMemo(() => unlisted().map(needsFromConnection))
  const needing = createMemo<readonly ProjectNeeds[]>(() => [...feedNeeds(), ...connectionNeeds()])

  return {
    /** Every known project with its chats. It builds the value of a project
     *  that answers for itself, so only an open list reads it. */
    projects: (): readonly FeedProjectChats[] => [...feedOnly(), ...unlisted().map(fromConnection)],
    /** The chats that need the person. A change of any other chat leaves the value as it was. */
    needing,
    /** The connected projects that answer for themselves, because the feed does not list them yet or there is none. */
    unlisted: (): readonly string[] => unlisted().map((project) => project.id),
    /** Whether some window, of this terminal or of another client, has the project open. */
    attended: (id: string): boolean => byId().get(id)?.attended ?? false,
    /** Hears each chat of the feed that changed, never what was so when the feed listed it first. */
    observe(observer: (changes: readonly FeedChatChange[]) => void): () => void {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    /** The project of a change. */
    find: (id: string): FeedProjectChats | undefined => byId().get(id),
    forget: feed?.forget,
    setProjectColor: feed?.setProjectColor,
    look: feed?.look,
    close,
  }
}

export type TerminalChats = ReturnType<typeof createTerminalChats>

/** The chats of a connected project that need the person, as its own selector
 *  orders them. The selector reads every chat for each change already, so
 *  this value only names what it found. */
function connectedNeeds(signals: ConnectedSignals): NeedingChats {
  const { rows } = signals.needsYou()
  function chatOf(need: NeedsYou["rows"][number] | undefined): NeedingChat | undefined {
    const row = need && signals.sessionRow(need.sessionId)
    return row && { id: row.id, title: row.title, ...(row.shortTitle === undefined ? {} : { shortTitle: row.shortTitle }), ...needOf(need) }
  }
  const get = (id: string): NeedingChat | undefined => chatOf(rows.find(({ sessionId }) => sessionId === id))
  return {
    get groups() {
      const chats = rows.map(chatOf).filter((chat) => chat !== undefined)
      return needGroups([...Map.groupBy(chats, needKind).values()])
    },
    count: rows.length, first: chatOf(rows[0]), get, has: (id) => rows.some(({ sessionId }) => sessionId === id),
    from(comes) {
      for (const need of rows) {
        const chat = chatOf(need)
        if (chat !== undefined && comes(chat)) return chat
      }
      return undefined
    },
  }
}

/** Why a chat needs the person, as the feed states it. */
function needOf(need: NeedsYou["rows"][number] | undefined): Pick<AccountFeedChat, "question" | "stopped"> {
  if (need === undefined) return {}
  return need.kind === "question" ? { question: { openedAt: need.since } } : { stopped: need.stopped }
}

/** The rows that the feed would state for these chats of a connected project. */
function connectedChats(signals: ConnectedSignals, rows: readonly SessionCatalogRow[]): AccountFeedChat[] {
  const { rows: needing, unread } = signals.needsYou()
  const needs = new Map(needing.map((row) => [row.sessionId, row]))
  const turns = signals.chatTurns()
  return rows.map((row): AccountFeedChat => ({
    id: row.id,
    title: row.title,
    ...(row.shortTitle === undefined ? {} : { shortTitle: row.shortTitle }),
    lastActiveAt: latestTurnAt(row, turns),
    active: row.lifecycleState === "active",
    working: isWorkingStatus(signals.statusView(row.id)),
    unread: unread.has(row.id),
    ...needOf(needs.get(row.id)),
  }))
}
