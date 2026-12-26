import { createSignal, Show } from "solid-js"
import { scrollEdges } from "../controls/scroll-edges.js"

import { actionKey } from "../../client/action-key.js"
import { useClient } from "../client-context.js"
import { Icon, ICONS } from "../controls/icons.js"
import { PlacementButton } from "./placement-button.js"
import { ModuleCounts } from "./counts/module-counts.js"
import { SessionList } from "./session-list.js"
import { useSessionActions } from "./session-actions.js"

/** The always-visible session list a wide container earns: the terminal's tab
 *  bar and sessions modal folded into one column beside the transcript. A
 *  narrow container gets the same list as a sheet instead. A host that
 *  reaches its machine through a relay heads the rail with the project and
 *  machine, the way to another project; the local page and the editor have
 *  no machine to choose. */
export function SessionRail() {
  const client = useClient()
  const [filter, setFilter] = createSignal("")
  const actions = useSessionActions()
  return (
    <aside class="rail" aria-label="Sessions">
      <Show when={client.stack?.placement()}>
        <div class="rail-place"><PlacementButton /></div>
      </Show>
      <div class="rail-head">
        <label class="rail-search">
          <Icon path={ICONS.search} size={13} />
          <input
            type="search"
            placeholder="Search sessions"
            aria-label="Search sessions"
            value={filter()}
            onInput={(event) => setFilter(event.currentTarget.value)}
          />
        </label>
        <ModuleCounts />
        <button class="ghost" title="New session" aria-label="New session" aria-busy={client.actions.working(actionKey("new-chat")) || undefined} onClick={() => client.actions.newSession()}>
          <Icon path={ICONS.plus} />
        </button>
      </div>
      <div class="rail-list scroll-edges" ref={scrollEdges} role="listbox" aria-label="Session list">
        <SessionList
          sessions={client.state().sessions}
          needsYou={client.state().needsYou}
          turns={client.state().turns}
          errors={client.state().sessionErrors}
          selected={client.state().sessionId}
          grouped
          filter={filter()}
          actions={actions}
        />
      </div>
    </aside>
  )
}
