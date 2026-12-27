import { createSignal, Show } from "solid-js"

import { actionKey } from "../../client/action-key.js"
import { useClient } from "../client-context.js"
import { Icon, ICONS } from "../controls/icons.js"
import { ModuleCounts } from "./counts/module-counts.js"
import { SessionList } from "./session-list.js"
import { useSessionActions } from "./session-actions.js"
import { Sheet, SheetOrigin } from "../sheets/sheet.js"
import { PreviewSheet } from "./preview/session-preview.js"
import { KERNEL_COMMAND_NAMES } from "../../../../src/protocol/commands/command-names.js"

/** The session list as a sheet, for a container too narrow to hold the rail.
 *  The same rows, actions, and search as the rail; only the frame differs. */
export function SessionsSheet() {
  const client = useClient()
  const [filter, setFilter] = createSignal("")
  const [preview, setPreview] = createSignal<string>()
  const dismiss = () => setPreview(undefined)
  const actions = { ...useSessionActions(), onPreview: setPreview }
  // Focus opens on the search field under a fine pointer, where the sheet is
  // a keyboard switcher: Mod+K, type, Enter. Under a coarse pointer a focused
  // field raises the phone keyboard over the very list the sheet exists to
  // show, so there the list takes focus and a person who wants to filter taps
  // the field.
  const searchFirst = matchMedia("(pointer: fine)").matches
  return (
    <><Sheet
      title={KERNEL_COMMAND_NAMES.sessions}
      fill
      onClose={client.closeSheet}
      tools={
        <button class="ghost" title="New session" aria-label="New session" aria-busy={client.actions.working(actionKey("new-chat")) || undefined} onClick={() => {
          // The sheet returns the focus as it closes, so the prompt can take it only after that.
          client.closeSheet()
          client.actions.newSession()
        }}>
          <Icon path={ICONS.plus} />
        </button>
      }
      search={
        <div class="sheet-search-row">
          <input
            class="sheet-search"
            type="search"
            placeholder="Search sessions"
            aria-label="Search sessions"
            value={filter()}
            onInput={(event) => setFilter(event.currentTarget.value)}
            data-autofocus={searchFirst ? true : undefined}
          />
          <ModuleCounts />
        </div>
      }
    >
      <div role="listbox" aria-label="Session list" tabIndex={-1} data-autofocus={searchFirst ? undefined : true}>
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
    </Sheet>
    <Show when={preview()} keyed>{id =>
      <SheetOrigin.Provider value={{ label: KERNEL_COMMAND_NAMES.sessions, back: dismiss }}>
        <PreviewSheet id={id} actions={actions} dismiss={dismiss} />
      </SheetOrigin.Provider>
    }</Show></>
  )
}
