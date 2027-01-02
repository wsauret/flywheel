import { HashMap, Option } from "effect"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { generationOf, parseReviewFact, type ReviewSource } from "./facts.js"

const SEVERAL = null

interface Claims {
  /** The chat that worked in each checkout, or null for several chats. */
  readonly workers: HashMap.HashMap<string, string | null>
  /** The chat that recorded each commit as its own first. */
  readonly makers: HashMap.HashMap<string, string>
}

/** One index over all chats, so that a caller reads no chat on its own. */
export function reviewClaims(reader: AsyncEventStateReadSurface): Promise<Claims> {
  const key = "review-claims"
  return heldProjection(reader, key, () => createEventProjection<Claims>(reader, {
    name: key, factTypes: ["review.source.recorded"],
    initialState: () => ({ workers: HashMap.empty(), makers: HashMap.empty() }),
    draft: state => state,
    reduce({ workers, makers }, event) {
      const fact = parseProjectionFact(event, parseReviewFact)
      if (fact.type !== "review.source.recorded" || fact.payload.ownerSessionId !== event.sessionId) return { workers, makers }
      const { shared, commits } = fact.payload
      return {
        workers: HashMap.modifyAt(workers, generationOf(fact.payload), known =>
          Option.some(Option.isNone(known) || known.value === event.sessionId ? event.sessionId : SEVERAL)),
        makers: shared ? makers : HashMap.mutate(makers, all => {
          for (const commit of commits) if (!HashMap.has(all, commit)) HashMap.set(all, commit, event.sessionId)
        }),
      }
    },
  })).replay()
}

/** Whether another chat than `owner` recorded a commit as its own. */
export async function othersCommits(reader: AsyncEventStateReadSurface, owner: string): Promise<(commit: string) => boolean> {
  const { makers } = await reviewClaims(reader)
  return commit => Option.getOrElse(HashMap.get(makers, commit), () => owner) !== owner
}

/** The sources as a comparison reads them, with the checkouts where other chats worked too. */
export async function readableSources(reader: AsyncEventStateReadSurface, sources: readonly ReviewSource[]): Promise<readonly ReviewSource[]> {
  if (sources.every(({ published }) => published)) return sources
  const { workers } = await reviewClaims(reader)
  return sources.map(source => Option.getOrUndefined(HashMap.get(workers, generationOf(source))) === SEVERAL ? { ...source, othersWorked: true } : source)
}