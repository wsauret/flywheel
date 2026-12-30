import { Show } from "solid-js"
import { scrollEdges } from "../controls/scroll-edges.js"

import { useSessionBrowser } from "./session-browser.js"
import { useClient } from "../client-context.js"
import { Icon, ICONS } from "../controls/icons.js"
import { ModuleCounts } from "./counts/module-counts.js"
import { BrowserList } from "./session-list.js"
import { useSessionActions } from "./session-actions.js"

/** The always-visible session list a wide container earns: the terminal's tab
 *  bar and sessions modal folded into one column beside the transcript. A
 *  narrow container gets the same list as a sheet instead. A host that
 *  reaches its machine through a relay heads the rail with the project and
 *  machine, the way to another project; the local page and the editor have
 *  no machine to choose. */
export function SessionRail() {
  const client = useClient()
  const browser = useSessionBrowser(() => { client.actions.newSession() })
  const actions = useSessionActions()
  return (
    <><aside class="rail" aria-label="Sessions">
      <Show when={client.account || client.stack?.placement()}>
        <div class="rail-place"><browser.Heading /><browser.InboxButton /></div>
      </Show>
      <div class="rail-head">
        <label class="rail-search">
          <Icon path={ICONS.search} size={13} />
          <browser.Search />
        </label>
        <ModuleCounts />
        <browser.NewButton />
      </div>
      <div class="rail-list scroll-edges" ref={scrollEdges} role="listbox" aria-label="Session list">
        <BrowserList browser={browser} actions={actions} />
      </div>
      <browser.AddBar />
    </aside><browser.Picker /></>
  )
}
