import type { StoredFact } from "../store/event-store-types.js"

/** The narrow write surface a typed-fact recorder needs: append one validated fact.
 *  `SessionFactWriter` satisfies this structurally, so recorders share one
 *  interface instead of each declaring a private writer shape. */
export interface FactRecorder<T> {
  record(fact: T): Promise<StoredFact | null>
}
