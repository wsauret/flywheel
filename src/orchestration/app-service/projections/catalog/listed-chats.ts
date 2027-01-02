import type { AccountFeedChat } from "../../../../protocol/rpc/account-feed.js"
import type { StoppedChat } from "../../../../protocol/session/unread-protocol-types.js"
import type { UnreadChatsProjection } from "../unread-chats-projection.js"
import type { WaitingSessionsProjection } from "../waiting-sessions-projection.js"

/** What a session list takes from a chat's metadata and its recorded work. */
export interface ChatTitleRow extends Pick<AccountFeedChat, "diffStats" | "usage" | "step" | "error" | "control"> {
  readonly title: string
  readonly shortTitle?: string
  readonly active: boolean
  /** The creation, else the last change, in epoch milliseconds. It stands in
   *  for a latest turn that no fact records (PI-INTERACTION-189). */
  readonly createdAt: number
}

/** The four inputs of the rows, each read by chat id. */
export interface ListedChatsInputs<Connection> {
  /** The root chats of the project, and nothing else, once `load` resolved. */
  readonly titles: { load(): Promise<void>; ids(): Iterable<string>; of(sessionId: string): ChatTitleRow | undefined }
  readonly waiting: Pick<WaitingSessionsProjection, "load" | "waiting" | "watch">
  readonly unread: Pick<UnreadChatsProjection<Connection>, "load" | "chat" | "watch" | "position">
  /** Whether the service owes the chat work, by `isWorkingStatus`. */
  readonly working: (sessionId: string) => boolean
}

export interface ListedChatsOptions {
  /** The position through which an earlier reading of the same project already
   *  announced its stops. A stop after it is new, although this reading finds
   *  it in its baseline. Without it, no stop of the baseline is new. */
  readonly announceAfter: number | undefined
  /** Told the chats whose row can have changed. */
  readonly changed: (sessionIds: ReadonlySet<string>) => void
}

/** The listed chats of one project, as the rows of the account feed
 *  (ARCH-PROTOCOL-071). An open project's control client and the reader of a
 *  closed project's store each join their own inputs here, so the two cases
 *  state a chat alike. The work for one change is one lookup in each input. */
export interface ListedChats {
  /** Resolves once every row is complete. */
  load(): Promise<void>
  rows(): AccountFeedChat[]
  /** The chat's row, or nothing for a session that is not a listed chat. */
  row(sessionId: string): AccountFeedChat | undefined
  /** A change of the chat's title row or of its work, which no projection reports. */
  touch(sessionId: string): void
  /** The position of the newest fact that the rows cover. */
  position(): number
  release(): void
}

export function createListedChats<Connection>(inputs: ListedChatsInputs<Connection>, options: ListedChatsOptions): ListedChats {
  const { titles, waiting, unread, working } = inputs
  const stops = [waiting.watch(options.changed), unread.watch(options.changed)]
  // The new stops that the baseline holds, by chat. Later ones are the unread
  // projection's to announce: a mark can list an old stop again.
  const missed = new Map<string, string>()
  const row = (sessionId: string): AccountFeedChat | undefined => {
    const title = titles.of(sessionId)
    if (title === undefined) return undefined
    const asks = waiting.waiting(sessionId)
    const read = unread.chat(sessionId)
    // The titles can drop a deleted chat later than the unread set does. A row
    // between the two would state the chat with no latest turn, so it would
    // change its place in every list before it leaves.
    if (read === undefined) return undefined
    const works = working(sessionId)
    const announcedStop = read.announcedStop ?? missed.get(sessionId)
    return {
      id: sessionId,
      title: title.title,
      ...(title.shortTitle === undefined ? {} : { shortTitle: title.shortTitle }),
      lastActiveAt: read.turnAt ?? title.createdAt,
      active: title.active,
      working: works,
      ...(title.control === undefined ? {} : { control: title.control }),
      ...(works && title.step !== undefined ? { step: title.step } : {}),
      ...(title.error ? { error: true } : {}),
      unread: read.unread,
      ...(title.diffStats === undefined ? {} : { diffStats: title.diffStats }),
      ...(title.usage === undefined ? {} : { usage: title.usage }),
      ...(asks === undefined ? {} : { question: { openedAt: asks.openedAt, ...(asks.question === undefined ? {} : { line: asks.question }) } }),
      ...(read.stopped === undefined ? {} : { stopped: stopOf(read.stopped) }),
      ...(announcedStop === undefined ? {} : { announcedStop }),
    }
  }
  return {
    async load() {
      await Promise.all([titles.load(), waiting.load(), unread.load()])
      const { announceAfter } = options
      if (announceAfter === undefined) return
      for (const sessionId of titles.ids()) {
        const read = unread.chat(sessionId)
        if (read?.stopped !== undefined && read.stopPosition !== undefined && read.stopPosition > announceAfter) missed.set(sessionId, read.stopped.stopKey)
      }
    },
    rows: () => [...titles.ids()].flatMap((sessionId) => row(sessionId) ?? []),
    row,
    touch(sessionId) { options.changed(new Set([sessionId])) },
    position: unread.position,
    release() { for (const stop of stops) stop() },
  }
}

function stopOf({ ending, firstLine, stoppedAt, stopKey }: StoppedChat): NonNullable<AccountFeedChat["stopped"]> {
  return { ending, ...(firstLine === undefined ? {} : { firstLine }), stoppedAt, stopKey }
}
