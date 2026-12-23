import type { GitView } from "../../../protocol/git/git-protocol-types.js"
import type { GitProjection } from "./changes/git-projection.js"

/** Where the project's clients look now. It is live state that the project's
 *  client facade holds, so reading it starts no request. */
export interface ClientPlaces {
  /** Whether a client is attached to the project. */
  attached(): boolean
  /** The Git state of the project root and of each held session's directory. */
  directories(): GitView["directories"]
  /** The directory of a session that a client holds. */
  directoryOf(sessionId: string): string | undefined
  /** The chats that a person is at (ARCH-SESSIONS-052). */
  present(): ReadonlySet<string>
  /** Runs `listener` after a change of any of these, until the returned function runs. */
  subscribe(listener: () => void): () => void
}

/** Joins the owners of each part. They keep their state, and the facade calls
 *  `changed` after it changed one of them. */
export function createClientPlaces(owners: {
  readonly git: Pick<GitProjection, "view" | "directoryOf">
} & Pick<ClientPlaces, "attached" | "present">): ClientPlaces & { changed(): void } {
  const listeners = new Set<() => void>()
  return {
    attached: owners.attached,
    directories: () => owners.git.view().directories,
    directoryOf: owners.git.directoryOf,
    present: owners.present,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    changed() { for (const listener of listeners) listener() },
  }
}
