import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"

/** The longest that an agent keeps others waiting while it resolves a conflict. */
const LONGEST_TURN_MS = 2 * 60_000

/** Lets agents whose work conflicts in the same files resolve one after the other. Each one then merges once with the work
 *  of all those before it, and not again after each of them. Work that merges cleanly waits for nobody (ARCH-TOOLS-098). */
export interface ConflictTurns {
  /** Takes the turn of an agent for the files of a conflict. True: the agent resolves them now. False: it waited for
   *  another agent, so its work has to be merged again. `onWait` hears the start and the end of a wait. An abort rejects,
   *  and gives the turn up. */
  take(directory: string, agent: string, paths: readonly string[], options?: { readonly signal?: AbortSignal | undefined; readonly onWait?: (waits: boolean) => void }): Promise<boolean>
  /** Ends the turn of an agent. An agent without one is no error. */
  release(directory: string, agent: string): void
}

interface Turn {
  readonly agent: string
  readonly paths: Set<string>
  /** Settles when nobody waits for this agent any more. */
  readonly over: Promise<void>
  end(): void
  limit?: ReturnType<typeof setTimeout>
}

export function createConflictTurns({ longestTurnMs = LONGEST_TURN_MS }: { readonly longestTurnMs?: number } = {}): ConflictTurns {
  /** The turns of each directory in the order in which they were taken. */
  const directories = new Map<string, Turn[]>()

  const release: ConflictTurns["release"] = (directory, agent) => {
    const turns = directories.get(directory) ?? []
    const turn = turns.find((each) => each.agent === agent)
    if (turn === undefined) return
    clearTimeout(turn.limit)
    turn.end()
    const rest = turns.filter((each) => each !== turn)
    if (rest.length > 0) directories.set(directory, rest)
    else directories.delete(directory)
  }

  return {
    release,
    async take(directory, agent, paths, { signal, onWait } = {}) {
      signal?.throwIfAborted()
      const turns = directories.get(directory) ?? []
      const own = turns.find((each) => each.agent === agent)
      if (own) {
        for (const path of paths) own.paths.add(path)
        return true
      }
      const before = turns.filter((each) => paths.some((path) => each.paths.has(path)))
      const { promise: over, resolve: end } = Promise.withResolvers<void>()
      const turn: Turn = { agent, paths: new Set(paths), over, end }
      directories.set(directory, [...turns, turn])
      if (before.length > 0) {
        onWait?.(true)
        try {
          // A turn waits only for earlier ones, so no two agents can wait for each other.
          await awaitWithAbortSignal(Promise.all(before.map((each) => each.over)), signal)
        } catch (error) {
          release(directory, agent)
          throw error
        } finally { onWait?.(false) }
      }
      turn.limit = setTimeout(() => { release(directory, agent) }, longestTurnMs)
      turn.limit.unref()
      return before.length === 0
    },
  }
}
