import { createAccountFeedLineReader, type AccountFeedChat, type AccountFeedLine, type AccountFeedProject } from "../../rpc/account-feed.js"
import { MAX_RECONNECT_ATTEMPT, reconnectBackoffMs, RUNTIME_LIVENESS_POLICY } from "../../runtime-liveness.js"
import { READING, type Reading, type Unanswered } from "../../runtime/reading.js"
import { compareNeedingChats, firstPosition, needGroups, needKind, needsPerson, replaceNeedingChat, type NeedingChat, type NeedingChats } from "./needing-chats.js"

/** A known project and its listed chats, in no stated order. */
export interface FeedProjectChats extends AccountFeedProject {
  /** The reader builds it at the first read, so a change of one chat costs
   *  the size of the project only to a caller that reads every chat. */
  readonly listed: readonly AccountFeedChat[]
  /** How many chats `listed` holds. */
  readonly listedCount: number
  /** The listed chats with a question or an unread stop. It keeps its
   *  identity while none of them changed. */
  readonly needing: NeedingChats
}

/** One chat that changed in a project whose chats were already listed. */
export interface FeedChatChange {
  /** The project's id. */
  readonly project: string
  /** The chat as last read, or nothing for one that is new to the list. */
  readonly before: AccountFeedChat | undefined
  readonly chat: AccountFeedChat
}

/** Opens one connection that carries the account feed. It hands each read of
 *  the socket to `onData` and settles when the connection ended, however it
 *  ended. An abort of `signal` ends the connection. */
export type ConnectAccountFeed = (onData: (chunk: Uint8Array) => void, signal: AbortSignal) => Promise<void>

export interface AccountFeedReader {
  /** Every known project as last read. A project that did not change keeps
   *  its identity, and so does the list when nothing changed. */
  projects(): readonly FeedProjectChats[]
  /** Whether a connection has named every project, including an empty list. */
  ready(): boolean
  /** What the reads of the list came to. It is ready once a connection has named every project. Once connections keep
   *  ending before the chats of each project were listed too, it says that the read failed, with the reason of the last,
   *  while the reader goes on trying: as `newer` behind the projects that it holds, else as the reading itself. One
   *  failure that heals says nothing. A list that was loaded whole stays ready, whatever its later connections come to. */
  reading(): Reading<readonly FeedProjectChats[]>
  /** Connects again now, in place of the connection or the wait that runs. */
  retry(): void
  /** Calls the listener once for each read of the socket that changed
   *  something, and for each change of `reading`, with the chats that changed or came since the read before.
   *  The first list of a project names none of its chats, and a new
   *  connection names only the chats that differ from what the reader held. */
  subscribe(listener: (changes: readonly FeedChatChange[]) => void): () => void
  close(): void
}

export interface AccountFeedReaderOptions {
  readonly connect: ConnectAccountFeed
  readonly now?: () => number
  readonly random?: () => number
  /** Waits before the next connection, and settles early when `signal` aborts. */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** How many connections in a row fail before the reader says so. */
const FAILURES_SAID = 2

/** How a connection that ended before the list was loaded reads. */
type FailedRead = Extract<Unanswered, { readonly kind: "failed" }>

/** What the reader holds of one project. */
interface HeldProject {
  project: AccountFeedProject
  readonly chats: Map<string, AccountFeedChat>
  /** Each alert kind keeps Needs you order, so partial host support needs no full scan. */
  readonly needing: { [kind in ReturnType<typeof needKind>]: NeedingChat[] }
  /** `needing` as the view states it, until one of them changes. */
  needingView: NeedingChats | undefined
  /** Whether `chats` was whole once, so that a later chat is a change. */
  complete: boolean
  /** The chats that a new connection has sent before it listed them all. */
  staged: Map<string, AccountFeedChat> | undefined
  /** The project with its chats, until one of them changes. */
  view: FeedProjectChats | undefined
}

/** Reads the account feed (ARCH-PROTOCOL-071) and connects again by itself
 *  after a break, with the delays of the runtime connection. It keeps what it
 *  holds until a new connection states it: the chats of a project until that
 *  connection listed them all, and a project until that connection named
 *  every project. So neither a restart of the service nor the read of a large
 *  project empties a list for a moment. Only the reads before the first whole
 *  list report that they fail, because nothing else says that it is missing. */
export function createAccountFeedReader(options: AccountFeedReaderOptions): AccountFeedReader {
  const now = options.now ?? performance.now.bind(performance)
  const wait = options.wait ?? waitFor
  const held = new Map<string, HeldProject>()
  const listeners = new Set<(changes: readonly FeedChatChange[]) => void>()
  const closing = new AbortController()
  let projects: readonly FeedProjectChats[] = []
  let ready = false
  /** Whether a connection has named every project and listed the chats of each. */
  let loaded = false
  /** How many connections in a row ended before the list was loaded, since the start or the last retry. */
  let failures = 0
  /** What a list that is not loaded says beside its projects: nothing until the reads keep failing, then the last
   *  failure, and that it reads again after a retry. */
  let unloaded: Unanswered | undefined
  let reading: Reading<readonly FeedProjectChats[]> = READING
  /** Ends the connection or the wait that runs, for a retry. */
  let turn = new AbortController()
  // The changes of the read that is being applied, by project and chat.
  let changes = new Map<string, FeedChatChange>()

  function setChat(project: HeldProject, id: string, chat: AccountFeedChat | undefined): void {
    const before = project.chats.get(id)
    if (chat === undefined) project.chats.delete(id)
    else project.chats.set(id, chat)
    if (before && needsPerson(before)) {
      replaceNeedingChat(project.needing[needKind(before)], before, undefined)
      project.needingView = undefined
    }
    if (chat && needsPerson(chat)) {
      replaceNeedingChat(project.needing[needKind(chat)], undefined, chat)
      project.needingView = undefined
    }
    if (chat === undefined || !project.complete) return
    const key = `${project.project.id}\0${id}`
    const earlier = changes.get(key)
    changes.set(key, { project: project.project.id, before: earlier ? earlier.before : before, chat })
  }

  function applyProject(next: AccountFeedProject, named: Set<string>): void {
    const first = !named.has(next.id)
    named.add(next.id)
    const current: HeldProject = held.get(next.id) ?? { project: next, chats: new Map(), needing: { question: [], completed: [], error: [] }, needingView: undefined, complete: false, staged: undefined, view: undefined }
    held.set(next.id, current)
    if (first) current.staged = new Map()
    if (next.chats.kind === "listed" && current.staged !== undefined) {
      const { staged } = current
      for (const id of current.chats.keys()) if (!staged.has(id)) setChat(current, id, undefined)
      for (const [id, chat] of staged) if (!sameRow(current.chats.get(id), chat)) setChat(current, id, chat)
      current.staged = undefined
      current.complete = true
    }
    // The chats that an earlier connection listed stand while this one reads.
    const chats = next.chats.kind === "reading" ? current.project.chats : next.chats
    current.project = { ...next, chats }
    current.view = undefined
  }

  /** A chat line changes the chats that this connection has not listed yet, or else the held ones. */
  function applyChat(projectId: string, id: string, chat: AccountFeedChat | undefined): void {
    const project = held.get(projectId)
    if (project === undefined) return
    if (project.staged === undefined) {
      setChat(project, id, chat)
      project.view = undefined
    } else if (chat === undefined) project.staged.delete(id)
    else project.staged.set(id, chat)
  }

  function apply(line: AccountFeedLine, named: Set<string>): void {
    switch (line.kind) {
      case "project": return applyProject(line.project, named)
      case "chat": return applyChat(line.project, line.chat.id, line.chat)
      case "chat.removed": return applyChat(line.project, line.chat, undefined)
      case "project.removed": held.delete(line.project); named.delete(line.project); return
      case "ready":
        for (const id of held.keys()) if (!named.has(id)) held.delete(id)
        ready = true
    }
  }

  function readingNow(): Reading<readonly FeedProjectChats[]> {
    const newer = loaded ? undefined : unloaded
    if (!ready) return newer ?? READING
    return reading.kind === "ready" && reading.value === projects && reading.newer === newer ? reading : { kind: "ready", value: projects, ...(newer === undefined ? {} : { newer }) }
  }

  function publish(): void {
    const next = [...held.values()].map((entry) => {
      entry.needingView ??= needingView(entry)
      entry.view ??= projectView(entry.project, entry.chats, entry.needingView)
      return entry.view
    })
    const changed = [...changes.values()]
    changes = new Map()
    const moved = next.length !== projects.length || next.some((project, index) => project !== projects[index])
    if (moved) projects = next
    loaded ||= ready && projects.every((project) => project.chats.kind !== "reading")
    const before = reading
    reading = readingNow()
    if (!moved && reading === before) return
    for (const listener of listeners) listener(changed)
  }

  /** Reads one connection until it ends, and answers why it ended. */
  async function readOnce(turned: AbortSignal): Promise<FailedRead> {
    const connection = new AbortController()
    const lines = createAccountFeedLineReader()
    // The projects that this connection named.
    const named = new Set<string>()
    let ended: FailedRead = { kind: "failed", cause: new Error("The machine ended the list before it was complete.") }
    try {
      await options.connect((chunk) => {
        if (connection.signal.aborted || closing.signal.aborted || turned.aborted) return
        const read = lines.push(chunk)
        for (const line of read.lines) apply(line, named)
        publish()
        if (read.kind === "failed") connection.abort(new Error("Flywheel could not read the list that the machine sent."))
      }, AbortSignal.any([connection.signal, closing.signal, turned]))
    } catch (cause) {
      // The reader connects again. The terminal already shows the state of its runtime connection.
      ended = { kind: "failed", cause }
    }
    if (connection.signal.aborted) ended = { kind: "failed", cause: connection.signal.reason }
    connection.abort()
    // What a broken connection staged is not whole, and the next one starts again.
    for (const project of held.values()) project.staged = undefined
    return ended
  }

  async function run(): Promise<void> {
    for (let attempt = 0; !closing.signal.aborted;) {
      const startedAt = now()
      const { signal } = turn
      const ended = await readOnce(signal)
      if (!loaded && !signal.aborted && !closing.signal.aborted) {
        failures += 1
        if (failures >= FAILURES_SAID) unloaded = ended
        publish()
      }
      if (now() - startedAt >= RUNTIME_LIVENESS_POLICY.heartbeatIntervalMs) attempt = 0
      if (!signal.aborted) await wait(reconnectBackoffMs(attempt, options.random), AbortSignal.any([closing.signal, signal]))
      if (signal.aborted) {
        attempt = 0
        continue
      }
      attempt = Math.min(attempt + 1, MAX_RECONNECT_ATTEMPT)
    }
  }
  void run()

  return {
    projects: () => projects,
    ready: () => ready,
    reading: () => reading,
    retry() {
      const ended = turn
      turn = new AbortController()
      failures = 0
      if (unloaded) unloaded = READING
      publish()
      ended.abort()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    close() {
      listeners.clear()
      closing.abort()
    },
  }
}

function projectView(project: AccountFeedProject, chats: ReadonlyMap<string, AccountFeedChat>, needing: NeedingChats): FeedProjectChats {
  let listed: readonly AccountFeedChat[] | undefined
  return {
    ...project, needing, listedCount: chats.size,
    get listed() {
      listed ??= [...chats.values()]
      return listed
    },
  }
}

function needingView({ chats, needing }: Pick<HeldProject, "chats" | "needing">): NeedingChats {
  const get = (id: string): NeedingChat | undefined => {
    const chat = chats.get(id)
    return chat !== undefined && needsPerson(chat) ? chat : undefined
  }
  const ordered = Object.values(needing)
  const groups = needGroups(ordered)
  const from: NeedingChats["from"] = (comes) => {
    let first: NeedingChat | undefined
    for (const group of ordered) {
      const chat = group[firstPosition(group, comes)]
      if (chat && (!first || compareNeedingChats(chat, first) < 0)) first = chat
    }
    return first
  }
  return {
    groups, count: groups.reduce((sum, group) => sum + group.count, 0),
    first: groups.map((group) => group.first).sort(compareNeedingChats)[0],
    get, has: (id) => get(id) !== undefined, from,
  }
}

/** Both rows come from one decoder, so equal rows have one spelling. */
function sameRow(held: AccountFeedChat | undefined, next: AccountFeedChat): boolean {
  return held !== undefined && JSON.stringify(held) === JSON.stringify(next)
}

/** Waits `ms`, and settles early when `signal` aborts. */
export function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(end, ms)
    signal.addEventListener("abort", end, { once: true })
    function end(): void {
      clearTimeout(timer)
      signal.removeEventListener("abort", end)
      resolve()
    }
  })
}
