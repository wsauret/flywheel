import { HashMap, Option } from "effect"
import { dirname } from "node:path"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { parseReviewFact } from "./facts.js"
import type { ReviewSource } from "./ownership.js"

/** The latest active segment of each checkout that a chat of the project owns, by its path. One index over all chats,
 *  so that a caller reads no chat on its own. */
export function activeClaims(reader: AsyncEventStateReadSurface): Promise<HashMap.HashMap<string, ReviewSource>> {
  const key = "review-active-checkouts"
  return heldProjection(reader, key, () => createEventProjection<HashMap.HashMap<string, ReviewSource>>(reader, {
    name: key, factTypes: ["review.source.recorded"],
    initialState: () => HashMap.empty(),
    draft: state => state,
    reduce(state, event) {
      const fact = parseProjectionFact(event, parseReviewFact)
      if (fact.type !== "review.source.recorded" || fact.payload.ownerSessionId !== event.sessionId) return state
      const source = fact.payload
      if (!source.published) return HashMap.set(state, source.checkout, source)
      // A delayed publication of an older segment cannot retire its successor.
      const current = Option.getOrUndefined(HashMap.get(state, source.checkout))
      return current?.id === source.id ? HashMap.remove(state, source.checkout) : state
    },
  })).replay()
}

/** A landing names files, not their checkout. */
export async function landingDestinations(reader: AsyncEventStateReadSurface, paths: readonly string[]) {
  const claims = await activeClaims(reader)
  return new Set(paths.map(path => {
    let directory = dirname(path)
    while (true) {
      const source = Option.getOrUndefined(HashMap.get(claims, directory))
      const parent = dirname(directory)
      if (source) return source
      if (parent === directory) break
      directory = parent
    }
    return undefined
  }))
}
