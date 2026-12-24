import { awaitChildSlot, type ChildSlotRegistry, type ChildSlotReservation } from "../../../agent-runtime/request/module-services/child-slot-registry.js"

/** The slot of one running child. A child whose script waits on children of its own cannot make a model request until
 *  the script's call ends, or until its park ends when the script runs in the background. It lends its slot meanwhile,
 *  because a tree whose running children all wait on their own children would otherwise stop. The child takes a slot
 *  again, in the order of the queue, before its next model request (`requestGate`). A lent slot is an ordinary free
 *  slot, so the registry knows no state for it. */
export function createChildSlot(slots: ChildSlotRegistry, runsCall: (toolUseId: string) => boolean) {
  let reservation: ChildSlotReservation | undefined
  let lent = false
  let parked = false
  /** The waits of scripts on a child. */
  let waits = 0
  const lend = (): void => {
    if (reservation === undefined) return
    reservation.release()
    reservation = undefined
    lent = true
  }
  return {
    /** The registry as the child's own dispatches use it: the same slots, and the waits of its scripts. */
    nested: {
      acquire: () => slots.acquire(),
      scriptWaits(toolUseId) {
        waits += 1
        if (parked || runsCall(toolUseId)) lend()
        return () => { waits -= 1 }
      },
    } satisfies ChildSlotRegistry,
    hold(held: ChildSlotReservation): void { reservation = held },
    park(isParked: boolean): void {
      parked = isParked
      if (parked && waits > 0) lend()
    },
    get lent(): boolean { return lent },
    /** Takes a slot again for a child that lent its own. An abort ends the wait without one. */
    async reclaim(signal: AbortSignal | undefined): Promise<void> {
      lent = false
      reservation = await awaitChildSlot(slots.acquire(), signal)
    },
    release(): void {
      reservation?.release()
      reservation = undefined
      lent = false
    },
  }
}
