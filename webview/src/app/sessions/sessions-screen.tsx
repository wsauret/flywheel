import { createSignal } from "solid-js"
import { scrollEdges } from "../controls/scroll-edges.js"

import { actionKey } from "../../client/action-key.js"
import { useClient } from "../client-context.js"
import { Icon, ICONS } from "../controls/icons.js"
import { PlacementButton } from "./placement-button.js"
import { ModuleCounts } from "./counts/module-counts.js"
import { SessionList } from "./session-list.js"
import { useSessionActions } from "./session-actions.js"

/** The session list as the phone's own screen: the one a chat sits above and
 *  a back swipe returns to. Its header names the project and the machine the
 *  phone is attached to, and is the way to the machines sheet, the way a chat
 *  header names the chat. The rows, actions, and search are the rail's. */
export function SessionsScreen() {
  const client = useClient()
  const [filter, setFilter] = createSignal("")
  const actions = useSessionActions()
  return (
    <section class="screen-sessions" aria-label="Sessions">
      <header class="toolbar">
        <PlacementButton />
        <span class="toolbar-spacer" />
        <button class="ghost" title="New session" aria-label="New session" aria-busy={client.actions.working(actionKey("new-chat")) || undefined} onClick={() => { client.actions.newSession(); client.stack?.openChat(client.state().sessionId) }}>
          <Icon path={ICONS.plus} />
        </button>
      </header>
      <div class="screen-tools">
        <label class="rail-search">
          <Icon path={ICONS.search} size={13} />
          {/* Not focused on arrival: a focused field raises the keyboard over
              the very list this screen exists to show. */}
          <input
            type="search"
            placeholder="Search sessions"
            aria-label="Search sessions"
            value={filter()}
            onInput={(event) => setFilter(event.currentTarget.value)}
          />
        </label>
        <ModuleCounts />
      </div>
      <div class="rail-list scroll-edges" ref={scrollEdges} role="listbox" aria-label="Session list">
        <SessionList
          sessions={client.state().sessions}
          needsYou={client.state().needsYou}
          turns={client.state().turns}
          errors={client.state().sessionErrors}
          selected={client.state().sessionId}
          shown={client.stack?.screen() === "sessions"}
          grouped
          filter={filter()}
          actions={actions}
        />
      </div>
    </section>
  )
}
