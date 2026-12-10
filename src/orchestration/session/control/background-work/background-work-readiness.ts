import type { ChildInterruption } from "./background-work-types.js"

export interface HandoffBlock {
  /** Running work that the agent waits for or stops. */
  active: number
  pending: number
  activeDescriptions: string[]
  pendingDescriptions: string[]
}

interface ReadinessEntry {
  interruption: ChildInterruption | undefined
  meta: { description: string }
}

/** Every tracked task is the agent's work, standing work included, except a
 *  child that its parent agent or the runtime interrupted. A person's
 *  interrupt leaves it the parent's work (PI-AGENT-025). */
export const ownedWork = (entry: ReadinessEntry): boolean => {
  const by = entry.interruption?.interruptedBy()
  return by === undefined || by === "person"
}

/** Classifies live ownership for handoff without owning task lifetime or delivery. */
export function backgroundHandoffBlock(entries: Iterable<ReadinessEntry>, pendingDescriptions: string[]): HandoffBlock | null {
  const owned = [...entries].filter(ownedWork)
  if (owned.length === 0 && pendingDescriptions.length === 0) return null
  const activeDescriptions = owned.map((item) => item.meta.description).filter((description) => description.trim().length > 0)
  return { active: owned.length, pending: pendingDescriptions.length, activeDescriptions, pendingDescriptions }
}
