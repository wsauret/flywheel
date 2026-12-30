import { createSignal, onCleanup, type Accessor } from "solid-js"
import type { ClientActions } from "../actions.js"
import type { RuntimeSession } from "../session/session.js"
import { createViewProjection, type ClientViewState } from "../session/view-state.js"

/** The one frame of the session that every component reads, for the life of the Solid owner. `onPaint` runs after each
 *  later frame is in place.
 *
 *  It coalesces bursts into one paint. A streaming turn publishes a delta per token, and rebuilding the frame for each
 *  one spends more time in the projection than in the renderer. */
export function createPaintedFrame(session: RuntimeSession, actions: Pick<ClientActions, "onSettled">, onPaint: () => void): Accessor<ClientViewState> {
  const project = createViewProjection()
  const [frame, setFrame] = createSignal(project(session))
  let pending: ReturnType<typeof setTimeout> | undefined
  const immediate = () => ({ sessionId: session.sessionId, opening: session.opening, localSubmissions: session.localSubmissions, recalledSubmissions: session.recalledSubmissions })
  let painted = immediate()
  const paint = (): void => {
    if (pending !== undefined) clearTimeout(pending)
    pending = undefined
    painted = immediate()
    setFrame(project(session))
    onPaint()
  }
  onCleanup(session.onChange(() => {
    // A move to another destination, and a message sent or taken back, paint
    // in the tap that asked for it, so the pane answers in the frame the
    // finger lifts.
    const moved = session.sessionId !== painted.sessionId || session.opening !== painted.opening
    if (moved || session.localSubmissions !== painted.localSubmissions || session.recalledSubmissions !== painted.recalledSubmissions) { paint(); return }
    if (pending !== undefined) return
    pending = setTimeout(paint, 16)
  }))
  // A control that saved a value closes when its action ends, so the frame
  // that holds the value is on screen by then.
  onCleanup(actions.onSettled(() => { if (pending !== undefined) paint() }))
  onCleanup(() => { if (pending !== undefined) clearTimeout(pending) })
  return frame
}
