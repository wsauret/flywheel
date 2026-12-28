import { createEffect, createSignal, on, onCleanup, Show, useContext } from "solid-js"

import { isActiveActivity } from "../../../../../src/protocol/runtime/app-service-types.js"
import { formatActivity, formatElapsed, formatStreamedTokens } from "../../../../../src/protocol/client/format.js"
import type { ClientViewState } from "../../../client/session/view-state.js"
import { TranscriptClock } from "../reading/row-time.js"

/** What the activity row reads of the open session's view. */
export type ActivityState = Pick<ClientViewState, "activity" | "activityStartedAt" | "waitingOn" | "streamingOutputChars" | "atTail" | "transcriptAvailable" | "settledOutputPosition" | "appliedOutputPosition">

/** Shows current activity until the transcript applies the settled output cursor.
 *  The row stays mounted while the session is idle, hidden and without text. */
export function ActivityStatus(props: { readonly state: ActivityState }) {
  type Lifecycle = "active" | "holding" | "exiting"
  const [lifecycle, setLifecycle] = createSignal<Lifecycle>("exiting")
  const [verb, setVerb] = createSignal("")
  const sharedClock = useContext(TranscriptClock)
  let row!: HTMLDivElement
  let observedActive = false
  let renderedFrame: number | undefined
  let exitFrame: number | undefined
  let exitScheduled = false

  const cancelExit = () => {
    if (renderedFrame !== undefined) cancelAnimationFrame(renderedFrame)
    if (exitFrame !== undefined) cancelAnimationFrame(exitFrame)
    renderedFrame = undefined
    exitFrame = undefined
    exitScheduled = false
  }
  const beginExit = () => {
    if (lifecycle() === "exiting" || exitScheduled) return
    exitScheduled = true
    renderedFrame = requestAnimationFrame(() => {
      renderedFrame = undefined
      exitFrame = requestAnimationFrame(() => {
        exitFrame = undefined
        exitScheduled = false
        observedActive = false
        setLifecycle("exiting")
        // The verb fades with the row, so it stays until the collapse ends. A
        // collapse that a new activity cuts leaves that activity's verb, and
        // reduced motion runs no transition, so the row empties at once.
        void Promise.allSettled(row.getAnimations().map((transition) => transition.finished)).then(() => {
          if (lifecycle() === "exiting") setVerb("")
        })
      })
    })
  }

  createEffect(on(
    () => [props.state.activity, props.state.transcriptAvailable, props.state.atTail, props.state.settledOutputPosition, props.state.appliedOutputPosition, props.state.waitingOn] as const,
    ([activity, transcriptAvailable, atTail, settled, applied, waitingOn]) => {
      if (waitingOn !== undefined) {
        cancelExit()
        observedActive = true
        setVerb(waitingOn)
        setLifecycle("active")
        return
      }
      if (isActiveActivity(activity)) {
        cancelExit()
        observedActive = true
        setVerb(`${formatActivity(activity)}…`)
        setLifecycle("active")
        return
      }
      if (observedActive && activity === "idle" && transcriptAvailable && atTail && settled !== null && (typeof settled === "object" || applied === null || applied < settled)) {
        cancelExit()
        setLifecycle("holding")
        return
      }
      beginExit()
    },
  ))

  onCleanup(cancelExit)
  const elapsed = () => lifecycle() !== "active" || props.state.activityStartedAt == null ? undefined : Math.max(0, (sharedClock?.now() ?? Date.now()) - props.state.activityStartedAt)
  // The count rises while output arrives, which shows that the model works. A parked session streams nothing.
  const streamed = () => lifecycle() !== "active" || props.state.waitingOn !== undefined ? undefined : formatStreamedTokens(props.state.streamingOutputChars, props.state.activity === "waiting")

  return (
    <div ref={element => { row = element }} class="activity-status" classList={{ hidden: lifecycle() === "exiting" }} aria-hidden={lifecycle() === "exiting"}>
      <div class="working">
        <span class="working-marker" />
        <span>{verb()}</span>
        <Show when={elapsed() !== undefined}><span>{formatElapsed(elapsed()!)}</span></Show>
        <Show when={streamed()}>{(tokens) => <span>{tokens()}</span>}</Show>
      </div>
    </div>
  )
}
