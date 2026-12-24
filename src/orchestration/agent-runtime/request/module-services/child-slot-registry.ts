const DEFAULT_CHILD_CONCURRENCY_LIMIT = 10;

export interface ChildSlotReservation {
  release(): void;
}

/** Result of asking for a slot. `acquired` grants immediately. `queued` means
 *  every slot is busy: the promise resolves with a reservation in FIFO order
 *  as running children release. `cancel()` withdraws a still-queued request
 *  and rejects the promise; once the grant has landed it is a no-op. */
type ChildSlotAcquisition =
  | { status: "acquired"; reservation: ChildSlotReservation }
  | {
      status: "queued";
      /** 1-based place in the wait queue at dispatch time. */
      position: number;
      limit: number;
      reservation: Promise<ChildSlotReservation>;
      cancel(): void;
    };

export interface ChildSlotRegistry {
  acquire(): ChildSlotAcquisition;
  /** Present for an agent that holds a slot itself. A script of the agent, which the call `toolUseId` runs, waits on a
   *  child from now on until the returned function is called, so the agent can lend its slot (`createChildSlot`). */
  scriptWaits?(toolUseId: string): () => void;
}

/** Waits for the slot of `acquisition`. Undefined when `signal` aborted first, which withdraws the request. */
export async function awaitChildSlot(acquisition: ChildSlotAcquisition, signal: AbortSignal | undefined): Promise<ChildSlotReservation | undefined> {
  if (acquisition.status === "acquired") return acquisition.reservation;
  if (signal?.aborted) acquisition.cancel();
  else signal?.addEventListener("abort", acquisition.cancel, { once: true });
  try {
    return await acquisition.reservation;
  } catch (error) {
    if (signal?.aborted) return undefined;
    throw error;
  } finally {
    signal?.removeEventListener("abort", acquisition.cancel);
  }
}

export function createChildSlotRegistry(
  limit = DEFAULT_CHILD_CONCURRENCY_LIMIT,
): ChildSlotRegistry {
  let active = 0;
  /** The queued requests in FIFO order. Each one is an entry of its own, so a cancel removes it without a search. */
  const waiting = new Set<(reservation: ChildSlotReservation) => void>();

  function makeReservation(): ChildSlotReservation {
    let released = false;
    return {
      release(): void {
        if (released) return;
        released = true;
        // Hand the freed slot to the oldest waiter; `active` only drops when
        // nobody is waiting, so the count always equals granted reservations.
        const [next] = waiting;
        if (next) {
          waiting.delete(next);
          next(makeReservation());
          return;
        }
        active--;
      },
    };
  }

  return {
    acquire(): ChildSlotAcquisition {
      if (active < limit) {
        active++;
        return { status: "acquired", reservation: makeReservation() };
      }
      const { promise, resolve, reject } = Promise.withResolvers<ChildSlotReservation>();
      waiting.add(resolve);
      return {
        status: "queued",
        position: waiting.size,
        limit,
        reservation: promise,
        cancel(): void {
          if (waiting.delete(resolve)) reject(new Error("dispatch cancelled while queued for a child slot"));
        },
      };
    },
  };
}