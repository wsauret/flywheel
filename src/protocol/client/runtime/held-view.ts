import type { AttachedRuntimeClient } from "../../runtime/app-service-types.js"
import { cursorKey, type RuntimeCursorIdentity, type RuntimePosition, type RuntimeUiPatchPayload } from "../../runtime/runtime-ui-protocol-types.js"
import { isGlobalRuntimeInvalidation } from "../../rpc/runtime-invalidation.js"
import { createReadRetry } from "./background-reads.js"
import { createCursorIntake, isLaneBreak } from "./cursor-intake.js"
import { failedReading } from "./connection-failures.js"
import { keepEqual, READING, type Reading } from "../../runtime/reading.js"

/** One whole view the runtime publishes on one cursor, held live.
 *
 *  A patch carries the complete view or folds into the held one, so a patch
 *  advances what is held and a gap or an invalidation reads the view again.
 *  The view is read once for each lane, when the lane opens: a lane break
 *  voids the cursor and reads nothing, because the next lane's read answers
 *  for it. A read that fails with its lane is silent; the next lane reads
 *  again. Other failures retry with backoff, and the last view stays. A read
 *  that answers with equal data keeps the held view's reference. */
export interface HeldView<View> {
  /** The last view read or published, or undefined until the first one. */
  readonly view: View | undefined
  /** The view with what it is worth: not read yet, failed, or ready with a failed reread behind it. */
  readonly reading: Reading<View>
  /** Settles once the first read has answered or failed. */
  readonly ready: Promise<void>
  /** Reads the view again now, without the wait of a failed read, as for Retry or after a write this client made. A
   *  reading that failed says that it is read again. */
  refresh(): Promise<void>
  dispose(): void
}

/** How a held view got its value: from a read, or from a published patch. */
export type HeldViewSource = "read" | "patch"

export interface HeldViewOptions<View> {
  readonly client: Pick<AttachedRuntimeClient, "subscribe" | "onLane"> & Partial<Pick<AttachedRuntimeClient, "query">>
  readonly cursor: RuntimeCursorIdentity
  /** Reads the whole view and the cursor position it answers at. */
  readonly read: () => Promise<{ readonly view: View; readonly position: RuntimePosition }>
  /** The view after a payload, or undefined for any other payload.
   *  `position` is the patch's own position, for a view that records it, and
   *  `current` is the view held before the patch, for a payload that folds
   *  into it instead of carrying the whole view. */
  readonly adopt: (payload: RuntimeUiPatchPayload, position: RuntimePosition, current: View | undefined) => View | undefined
  readonly changed?: (view: View, source: HeldViewSource) => void
  /** Hears each new `reading`, before `changed` hears the view in it. */
  readonly onReading?: (reading: Reading<View>) => void
  /** Names the view in a read failure's diagnostic. */
  readonly label: string
  readonly onDiagnostic?: (message: string, cause: unknown) => void
}

export function createHeldView<View>(options: HeldViewOptions<View>): HeldView<View> {
  const key = cursorKey(options.cursor)
  let view: View | undefined
  let reading: Reading<View> = READING
  const publish = (next: Reading<View>): void => { reading = next; options.onReading?.(next) }
  let generation = 0
  let disposed = false
  let laneOpen = true
  const first = Promise.withResolvers<void>()
  const makeRetry = () => createReadRetry({ query: options.client.query ?? options.read }, options.label, () => { void refresh() }, (cause) => options.onDiagnostic?.(`${options.label} read failed`, cause))
  let retry = makeRetry()

  const intake = createCursorIntake({
    cursor: options.cursor,
    onApply(patch) {
      const next = options.adopt(patch.payload, patch.position, view)
      if (next === undefined) return
      view = next
      retry.succeeded()
      publish({ kind: "ready", value: next })
      options.changed?.(next, "patch")
    },
    onRecover() { void refresh() },
  })

  async function refresh(): Promise<void> {
    if (disposed) return
    const read = ++generation
    intake.beginRead()
    try {
      const answer = await retry.read(() => disposed || read !== generation ? Promise.resolve(undefined) : options.read())
      if (disposed || read !== generation || answer === undefined) return
      const next = keepEqual(view, answer.view)
      view = next
      retry.succeeded()
      publish({ kind: "ready", value: next })
      options.changed?.(next, "read")
      // Seeding applies the patches held while the read was out, which are
      // newer than the view it answered with.
      intake.seed(answer.position)
    } catch (cause) {
      if (disposed || !laneOpen || read !== generation) return
      retry.failed(cause)
      const newer = failedReading(cause)
      publish(reading.kind === "ready" ? { ...reading, newer } : newer)
    } finally {
      first.resolve()
    }
  }

  const unsubscribe = options.client.subscribe((event) => {
    if (disposed || event.type !== "patch") return
    if (isLaneBreak(event.patch)) {
      laneOpen = false
      generation += 1
      retry.dispose()
      intake.reset()
      return
    }
    if (!isGlobalRuntimeInvalidation(event.patch) && cursorKey(event.patch.cursor) !== key) return
    // A read answers with the whole view, so a gap gains nothing by waiting
    // to close: the read repairs it at once.
    if (intake.accept(event.patch) === "gap" && intake.heldPosition !== null) void refresh()
  })
  const stopLanes = options.client.onLane(() => {
    laneOpen = true
    retry.dispose()
    retry = makeRetry()
    void refresh()
  })

  return {
    get view() { return view },
    get reading() { return reading },
    ready: first.promise,
    refresh() {
      if (reading.kind === "failed") publish(READING)
      else if (reading.kind === "ready" && reading.newer?.kind === "failed") publish({ ...reading, newer: READING })
      retry.expedite()
      return refresh()
    },
    dispose() {
      if (disposed) return
      disposed = true
      generation += 1
      retry.dispose()
      stopLanes()
      unsubscribe()
      intake.reset()
      first.resolve()
    },
  }
}
