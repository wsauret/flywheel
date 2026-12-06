import { createEffect, onCleanup, type Accessor } from "solid-js"

/** Calls `start` once, after readiness survives a deferred turn; readiness loss or owner disposal cancels a pending start. */
export function startWhenReady(ready: Accessor<boolean>, start: () => void): void {
  let started = false
  createEffect(() => {
    if (started || !ready()) return
    const timer = setTimeout(() => {
      started = true
      start()
    }, 0)
    onCleanup(() => clearTimeout(timer))
  })
}
