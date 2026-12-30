import { scrollEdges } from "../controls/scroll-edges.js"

import { useSessionBrowser } from "./session-browser.js"
import { useClient } from "../client-context.js"
import { Icon, ICONS } from "../controls/icons.js"
import { ModuleCounts } from "./counts/module-counts.js"
import { BrowserList } from "./session-list.js"
import { useSessionActions } from "./session-actions.js"

/** The session list as the phone's own screen: the one a chat sits above and
 *  a back swipe returns to. Its header names the project and the machine the
 *  phone is attached to, and is the way to the machines sheet, the way a chat
 *  header names the chat. The rows, actions, and search are the rail's. */
export function SessionsScreen() {
  const client = useClient()
  const browser = useSessionBrowser(() => { client.actions.newSession(); client.stack?.openChat(client.state().sessionId) })
  const actions = useSessionActions()
  return (
    <><section class="screen-sessions" aria-label="Sessions">
      <header class="toolbar">
        <browser.Heading />
        <span class="toolbar-spacer" />
        <browser.InboxButton />
        <browser.NewButton />
      </header>
      <div class="screen-tools">
        <label class="rail-search">
          <Icon path={ICONS.search} size={13} />
          {/* Not focused on arrival: a focused field raises the keyboard over
              the very list this screen exists to show. */}
          <browser.Search />
        </label>
        <ModuleCounts />
      </div>
      <div class="rail-list scroll-edges" ref={scrollEdges} role="listbox" aria-label="Session list">
        <BrowserList browser={browser} actions={actions} shown={client.stack?.screen() === "sessions"} />
      </div>
      <browser.AddBar />
    </section><browser.Picker /></>
  )
}
