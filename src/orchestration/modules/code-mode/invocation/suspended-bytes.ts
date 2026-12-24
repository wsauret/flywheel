/** What one script takes of the bytes that all suspended scripts may hold together. */
export interface SuspendedShare {
  /** Reserves up to `most` bytes for a state that is not taken yet, and returns how many. Other scripts cannot count on
   *  these bytes until `hold` replaces the reservation. */
  reserve(most: number): number
  /** The bytes that the script takes from now on. */
  hold(bytes: number): void
}

/** Bounds the states of the suspended scripts of one service. It gives each script its own share. */
export function createSuspendedBytes(limit: number): () => SuspendedShare {
  let taken = 0
  return () => {
    let held = 0
    const hold = (bytes: number): void => {
      taken += bytes - held
      held = bytes
    }
    return {
      hold,
      reserve(most) {
        hold(Math.min(most, limit - taken + held))
        return held
      },
    }
  }
}
