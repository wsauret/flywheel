import { Effect, Queue, Stream } from "effect"

const STILL_OPENING = Symbol("still opening")

/** The silence deadline of the event lane (ARCH-PROTOCOL-021). It counts from
 *  the last sign of life: a frame of the lane, or a report that the runtime is
 *  still opening the project of an attach whose lane carries nothing yet. */
export interface LaneSilenceDeadline {
  /** Restarts the deadline of the running attempt, if one runs. */
  readonly reportOpening: () => void
  /** `frames`, failed with `silence()` once no sign of life came for `deadlineMs`. */
  readonly apply: <A, E, R, Silence>(frames: Stream.Stream<A, E, R>, deadlineMs: number, silence: () => Silence) => Stream.Stream<A, E | Silence, R>
}

export function createLaneSilenceDeadline(): LaneSilenceDeadline {
  let offerReport: (() => void) | undefined
  const reports = Stream.callback<typeof STILL_OPENING>((queue) => Effect.acquireRelease(
    Effect.sync(() => {
      const offer = (): void => { Queue.offerUnsafe(queue, STILL_OPENING) }
      offerReport = offer
      return offer
    }),
    (offer) => Effect.sync(() => { if (offerReport === offer) offerReport = undefined }),
  ))
  return {
    reportOpening: () => { offerReport?.() },
    apply: (frames, deadlineMs, silence) => frames.pipe(
      Stream.merge(reports, { haltStrategy: "left" }),
      Stream.timeoutOrElse({ duration: deadlineMs, orElse: () => Stream.fail(silence()) }),
      Stream.filter((item): item is Exclude<typeof item, typeof STILL_OPENING> => item !== STILL_OPENING),
    ),
  }
}
