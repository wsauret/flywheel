import type { ProjectOffers } from "./add-project.js"
import { type AccountProjectLine, type AccountProjectRow, createAccountProjectLineReader } from "../../rpc/account-projects.js"
import type { AccountProjectAnswer, AccountProjectRequest } from "../../runtime/project-acts.js"
import { MAX_RECONNECT_ATTEMPT, reconnectBackoffMs } from "../../runtime/reconnect-backoff.js"
import { type ConnectAccountFeed, waitFor } from "../session/account-feed-reader.js"

/** Every project of this machine, as the Projects view and the questions of a
 *  terminal reach them through the account service. */
export interface AccountProjects {
  readonly offers?: ProjectOffers
  /** Opens one connection that carries the rows of the Projects view. The
   *  service reads the numbers of the rows only while it is open. */
  readonly connect: ConnectAccountFeed
  /** Sends one act and answers what became of it. Rejects when the service
   *  closed before it answered. */
  readonly request: (request: AccountProjectRequest) => Promise<AccountProjectAnswer>
}

export interface AccountProjectsReader {
  /** The rows as last read, in no stated order. A row that did not change keeps its identity. */
  rows(): readonly AccountProjectRow[]
  /** Whether a connection has named every project. */
  ready(): boolean
  /** Ends the connection, and with it the reads of the service. */
  close(): void
}

/** Reads the rows of the Projects view until `close`, and connects again by
 *  itself after a break. It keeps what it holds until the new connection named
 *  every project. `changed` is called after each read that changed something. */
export function createAccountProjectsReader({ connect, changed, wait = waitFor }: {
  readonly connect: ConnectAccountFeed
  readonly changed: () => void
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>
}): AccountProjectsReader {
  const closing = new AbortController()
  const held = new Map<string, AccountProjectRow>()
  let ready = false
  let rows: readonly AccountProjectRow[] = []

  function apply(line: AccountProjectLine, named: Set<string>): void {
    switch (line.kind) {
      case "project": {
        const { project } = line
        named.add(project.id)
        // A new connection reads the numbers again. The ones that were read stand until then.
        const measured = project.measured ?? held.get(project.id)?.measured
        held.set(project.id, measured === undefined ? project : { ...project, measured })
        return
      }
      case "project.removed": held.delete(line.project); named.delete(line.project); return
      case "ready":
        for (const id of held.keys()) if (!named.has(id)) held.delete(id)
        ready = true
    }
  }

  /** Reads one connection until it ends, and answers whether it brought a line. */
  async function readConnection(): Promise<boolean> {
    const connection = new AbortController()
    const lines = createAccountProjectLineReader()
    const named = new Set<string>()
    let answered = false
    try {
      await connect((chunk) => {
        if (connection.signal.aborted || closing.signal.aborted) return
        const read = lines.push(chunk)
        if (read.lines.length > 0) {
          answered = true
          for (const line of read.lines) apply(line, named)
          rows = [...held.values()]
          changed()
        }
        if (read.kind === "failed") connection.abort()
      }, AbortSignal.any([connection.signal, closing.signal]))
    } catch {
      // The reader connects again. The terminal already shows the state of its runtime connection.
    } finally {
      connection.abort()
    }
    return answered
  }

  async function run(): Promise<void> {
    for (let attempt = 0; !closing.signal.aborted; attempt = Math.min(attempt + 1, MAX_RECONNECT_ATTEMPT)) {
      if (await readConnection()) attempt = 0
      await wait(reconnectBackoffMs(attempt), closing.signal)
    }
  }
  void run()

  return { rows: () => rows, ready: () => ready, close: () => { closing.abort() } }
}
