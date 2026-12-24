/** Waits on live state that has no event for each condition. */
interface StateWaits {
  /** Resolves once `open` answers false. Nothing else ends the wait, so a
   *  caller that the state's owner can leave waiting races it with that
   *  owner's end. */
  whileOpen(open: () => boolean): Promise<void>
  /** Ends each wait whose condition is over. The owner calls it after every change. */
  settle(): void
}

export function createStateWaits(): StateWaits {
  const waits = new Set<{ readonly open: () => boolean; readonly end: () => void }>()
  return {
    whileOpen(open) {
      if (!open()) return Promise.resolve()
      const ended = Promise.withResolvers<void>()
      waits.add({ open, end: ended.resolve })
      return ended.promise
    },
    settle() {
      for (const wait of waits) if (!wait.open()) {
        waits.delete(wait)
        wait.end()
      }
    },
  }
}
