/** Settles when the event loop should stop waiting on its current race: a
 *  close, a reconnect request, or the last subscriber leaving. */
export interface Wake {
  readonly promise: Promise<void>
  readonly resolve: () => void
}

/** Waits `milliseconds` on a timer, or less once `woken` settles. `Infinity` waits for `woken` alone. */
export async function waitOrWake(milliseconds: number, woken: Promise<void>): Promise<void> {
  // A timer takes no such delay, and would end at once.
  if (milliseconds === Infinity) return woken
  let timer: ReturnType<typeof setTimeout> | undefined
  const delayed = new Promise<void>((resolve) => { timer = setTimeout(resolve, milliseconds) })
  try {
    await Promise.race([delayed, woken])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function makeWake(): Wake {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}
