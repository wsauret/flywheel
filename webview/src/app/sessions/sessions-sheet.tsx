import { createSignal, Show } from "solid-js"

import { useSessionBrowser } from "./session-browser.js"
import { useClient } from "../client-context.js"
import { ModuleCounts } from "./counts/module-counts.js"
import { BrowserList } from "./session-list.js"
import { useSessionActions } from "./session-actions.js"
import { Sheet, SheetOrigin } from "../sheets/sheet.js"
import { PreviewSheet } from "./preview/session-preview.js"
import { KERNEL_COMMAND_NAMES } from "../../../../src/protocol/commands/command-names.js"

/** The session list as a sheet, for a container too narrow to hold the rail.
 *  The same rows, actions, and search as the rail; only the frame differs. */
export function SessionsSheet() {
  const client = useClient()
  const browser = useSessionBrowser(() => { client.closeSheet(); client.actions.newSession() })
  const [preview, setPreview] = createSignal<{ id: string; projectId: string | undefined }>()
  const dismiss = () => setPreview(undefined)
  const actions = { ...useSessionActions(), onPreview: (id: string, projectId?: string) => setPreview({ id, projectId }) }
  // Focus opens on the search field under a fine pointer, where the sheet is
  // a keyboard switcher: Mod+K, type, Enter. Under a coarse pointer a focused
  // field raises the phone keyboard over the very list the sheet exists to
  // show, so there the list takes focus and a person who wants to filter taps
  // the field.
  const searchFirst = matchMedia("(pointer: fine)").matches
  return (
    <><Sheet
      title={<Show when={browser.account || browser.adding()} fallback={KERNEL_COMMAND_NAMES.sessions}><browser.Title /> · {browser.subtitle()}</Show>}
      onBack={browser.scope() || browser.adding() ? browser.back : undefined}
      footer={browser.offers && !browser.adding() && !browser.scope() ? <browser.AddBar /> : undefined}
      fill
      onClose={client.closeSheet}
      tools={<><browser.InboxButton /><browser.NewButton /></>}
      search={
        <div class="sheet-search-row">
          <browser.Search sheet autofocus={searchFirst} />
          <ModuleCounts />
        </div>
      }
    >
      <div role="listbox" aria-label="Session list" tabIndex={-1} data-autofocus={searchFirst ? undefined : true}>
        <BrowserList browser={browser} actions={actions} />
      </div>
    </Sheet>
    <Show when={preview()} keyed>{target =>
      <SheetOrigin.Provider value={{ label: KERNEL_COMMAND_NAMES.sessions, back: dismiss }}>
        <PreviewSheet id={target.id} projectId={target.projectId} actions={target.projectId ? browser.actionsFor(actions, target.projectId) : actions} dismiss={dismiss} />
      </SheetOrigin.Provider>
    }</Show><browser.Picker /></>
  )
}
