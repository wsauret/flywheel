interface Window<Work> {
  readonly owner: string
  readonly work: Work
  /** In whole seconds, as the logs of Git count. */
  readonly start: number
  end?: number
}

/** When the observed Git commands of each place ran, and what each can do there. Only commands that ran at the same
 *  second can have made the same commit. An ended window goes when no command that started before its end still runs. */
export function createWindows<Work>() {
  const places = new Map<string, Set<Window<Work>>>()
  const now = () => Math.floor(Date.now() / 1000)
  return {
    /** Answers what to call when the command ended and what it did is read. */
    open(names: readonly string[], owner: string, work: Work): () => void {
      const window: Window<Work> = { owner, work, start: now() }
      for (const name of names) places.set(name, (places.get(name) ?? new Set()).add(window))
      return () => {
        window.end = now()
        for (const name of names) {
          const windows = places.get(name)
          if (!windows) continue
          const oldest = Math.min(...[...windows].flatMap(({ start, end }) => end === undefined ? [start] : []))
          for (const other of windows) if (other.end !== undefined && other.end < oldest) windows.delete(other)
          if (!windows.size) places.delete(name)
        }
      }
    },
    /** The commands of other chats that ran in the place at the second `at`. */
    othersAt: (name: string, owner: string, at: number): readonly Work[] =>
      [...places.get(name) ?? []].flatMap(window => window.owner !== owner && window.start <= at && (window.end ?? Infinity) >= at ? [window.work] : []),
    /** Whether any observed command of the place runs, or ended since the second `since`. */
    usedSince: (name: string, since: number) => [...places.get(name) ?? []].some(({ end }) => (end ?? Infinity) >= since),
  }
}