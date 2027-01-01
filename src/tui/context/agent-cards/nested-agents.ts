import { createComputed, createContext, createEffect, createSignal, on, onCleanup, untrack, useContext, type Accessor } from "solid-js"
import { backgroundRows, createNestedAgentsFeed, type AgentEntry, type BackgroundIndexState, type NestedAgentsFeed } from "../../../protocol/client/work/background-index.js"

/** The agents that hang under the lines of the transcript inside. Without a provider, as in a preview, none do. */
const NestedAgentsContext = createContext<NestedAgentsFeed>()
export const NestedAgentsProvider = NestedAgentsContext.Provider

/** The nested agents of the session whose held index `index` reads. Reads nothing from the runtime. */
export function createNestedAgents(index: Accessor<BackgroundIndexState | undefined>): NestedAgentsFeed {
  const feed = createNestedAgentsFeed()
  createComputed(on(() => backgroundRows(index()), feed.publish))
  return feed
}

const NONE: readonly AgentEntry[] = []

/** The agents under the subagent that `toolUseId` launched. */
export function useNestedAgents(toolUseId: Accessor<string>): Accessor<readonly AgentEntry[]> {
  const feed = useContext(NestedAgentsContext)
  if (feed === undefined) return () => NONE
  const [nested, setNested] = createSignal(untrack(() => feed.get(toolUseId())))
  createEffect(on(toolUseId, (id) => {
    setNested(feed.get(id))
    onCleanup(feed.subscribe(id, setNested))
  }))
  return () => nested() ?? NONE
}
