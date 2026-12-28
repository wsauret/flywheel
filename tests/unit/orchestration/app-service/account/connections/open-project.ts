import { createProjectRuntime } from "../../../../../../src/orchestration/app-service/account/projects/project-runtime.js"
import type { ListedChats, ListedChatsOptions } from "../../../../../../src/orchestration/app-service/projections/catalog/listed-chats.js"
import type { AccountFeedChat } from "../../../../../../src/protocol/rpc/account-feed.js"

/** An open project whose rows the test moves. */
export class OpenProject {
  readonly rows = new Map<string, AccountFeedChat>()
  readonly loaded = Promise.withResolvers<void>()
  reads = 0
  followers = 0
  attendedWatchers = 0
  readonly runtime = createProjectRuntime({
    projectRoot: "/work", idleGraceMs: 0, blockers: async () => [], onIdle: async () => {},
    closeEndpoint: async () => {}, closeTransports: async () => {}, runShutdownBarrier: async () => {},
  })
  announceAfter: number | undefined
  #changed: ListedChatsOptions["changed"] = () => {}
  constructor(rows: readonly AccountFeedChat[], loaded = true) {
    for (const row of rows) this.rows.set(row.id, row)
    if (loaded) this.loaded.resolve()
  }
  set(row: AccountFeedChat): void {
    this.rows.set(row.id, row)
    this.#changed(new Set([row.id]))
  }
  remove(id: string): void {
    this.rows.delete(id)
    this.#changed(new Set([id]))
  }
  follow({ announceAfter, changed }: ListedChatsOptions): ListedChats {
    this.followers += 1
    this.announceAfter = announceAfter
    this.#changed = changed
    return {
      load: () => this.loaded.promise,
      rows: () => { this.reads += this.rows.size; return [...this.rows.values()] },
      row: (id) => { this.reads += 1; return this.rows.get(id) },
      touch: () => {}, position: () => 40, release: () => { this.followers -= 1 },
    }
  }
  attended(): boolean { return this.runtime.attended() }
  watchAttended(listener: () => void): () => void {
    this.attendedWatchers += 1
    const stop = this.runtime.watchAttended(listener)
    return () => { this.attendedWatchers -= 1; stop() }
  }
  async dispose(): Promise<void> {}
}
