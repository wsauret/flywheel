import { Schema } from "effect"
import { createSignal } from "solid-js"

/** The host can carry this one browser preference between local project origins. */
export const accountPinsKey = (machineId: string): string => `flywheel.sessions.pins:${machineId}`

const Pin = Schema.Struct({ pinned: Schema.Boolean, revision: Schema.Int })
const decodePins = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Pin]))))
type Pins = Map<string, typeof Pin.Type>

// Back can restore an older origin. Keep unpins as revisions too, so that
// neither an absent entry nor a stale one reverses a later choice.
function mergedPins(current: Pins, saved: string | null): Pins {
  const next = new Map(current)
  if (saved) {
    for (const [id, pin] of decodePins(saved)) {
      const previous = next.get(id)
      if (!previous || pin.revision > previous.revision || (pin.revision === previous.revision && !pin.pinned)) next.set(id, pin)
    }
  }
  return next
}

/** Incorporates the choices from a project switch into the destination origin. */
export function mergeAccountPins(saved: string | null, incoming: string): string {
  return JSON.stringify([...mergedPins(mergedPins(new Map(), saved), incoming)])
}

/** Pins belong to this browser, even when the terminal uses the same account. */
export function createAccountPins(machineId: string) {
  const key = accountPinsKey(machineId)
  const read = (current: Pins): Pins => {
    try { return mergedPins(current, localStorage.getItem(key)) } catch { return new Map(current) }
  }
  const [pins, setPins] = createSignal(read(new Map()))
  return {
    pinned: (projectId: string, sessionId: string) => pins().get(JSON.stringify([projectId, sessionId]))?.pinned ?? false,
    togglePin(projectId: string, sessionId: string) {
      const id = JSON.stringify([projectId, sessionId])
      const next = read(pins())
      const revision = Math.max(Date.now(), (next.get(id)?.revision ?? 0) + 1)
      next.set(id, { pinned: !pins().get(id)?.pinned, revision })
      setPins(next)
      try { localStorage.setItem(key, JSON.stringify([...next])) } catch {
        // Storage denied or full. Do not undo a choice on this page.
      }
    },
  }
}
