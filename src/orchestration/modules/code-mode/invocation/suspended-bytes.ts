import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"

/** What one script takes of the bytes that all suspended scripts may hold together. */
export interface SuspendedShare {
  /** Reserves up to `most` bytes for a state that is not taken yet, and returns how many. Other scripts cannot count on
   *  these bytes until `hold` replaces the reservation. */
  reserve(most: number): number
  /** The bytes that the script takes from now on. */
  hold(bytes: number): void
  /** Takes `bytes` for a state that is not loaded yet, once they fit and each earlier request of this kind has its own.
   *  Rejects when `signal` aborts first, and then takes none. */
  acquire(bytes: number, signal: AbortSignal): Promise<void>
}

/** Bounds the states of the suspended scripts of one service. It gives each script its own share. */
export function createSuspendedBytes(limit: number): () => SuspendedShare {
  let taken = 0
  const waiting: { readonly bytes: number; readonly grant: () => void }[] = []
  const grantWaiting = (): void => {
    while (waiting[0] && taken + waiting[0].bytes <= limit) waiting.shift()?.grant()
  }
  return () => {
    let held = 0
    const hold = (bytes: number): void => {
      taken += bytes - held
      held = bytes
      grantWaiting()
    }
    return {
      hold,
      reserve(most) {
        hold(Math.min(most, Math.max(0, limit - taken + held)))
        return held
      },
      async acquire(bytes, signal) {
        const granted = Promise.withResolvers<void>()
        const request = { bytes, grant: () => { taken += bytes; held += bytes; granted.resolve() } }
        waiting.push(request)
        grantWaiting()
        try {
          await awaitWithAbortSignal(granted.promise, signal)
        } catch (error) {
          const index = waiting.indexOf(request)
          if (index < 0) hold(0)
          else {
            waiting.splice(index, 1)
            grantWaiting()
          }
          throw error
        }
      },
    }
  }
}
