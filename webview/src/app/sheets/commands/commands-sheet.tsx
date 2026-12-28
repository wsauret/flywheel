import { createMemo, createSignal, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { BuiltInCommandDescriptor } from "../../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { commandDetail, COMMAND_MENU_SECTIONS } from "../../../client/commands/command-choices.js"
import { searchCommands } from "../../../../../src/protocol/settings/setting-catalog.js"
import { useClient } from "../../client-context.js"
import { offeredCommandGroups } from "./surfaces.js"
import { Sheet, SheetRow } from "../sheet.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

/** Picking a command inserts its canonical token unless the caller handles the pick. */
export function CommandsSheet(props: { readonly onPick?: (name: string) => void } = {}) {
  const client = useClient()
  const [filter, setFilter] = createSignal("")
  const matches = (commands: readonly BuiltInCommandDescriptor[]) => {
    const query = filter().trim()
    const rows = commands.map(command => ({
      command, label: command.title, topic: "", description: command.description,
      tokens: [command.id, ...command.aliases],
    }))
    return searchCommands(rows, query).map(row => ({ id: row.command.id, detail: commandDetail(row, query) }))
  }
  const groups = createMemo(() => {
    const catalog = offeredCommandGroups(client)
    return [
      { kind: "top", title: COMMAND_MENU_SECTIONS.top, commands: catalog.top },
      { kind: "chat", title: COMMAND_MENU_SECTIONS.chat, commands: catalog.chat },
      { kind: "rest", title: COMMAND_MENU_SECTIONS.rest, commands: [...catalog.more, ...catalog.rest] },
    ].map((group) => ({ ...group, commands: matches(group.commands) })).filter((group) => group.commands.length > 0)
  })
  const pick = (id: string) => {
    client.closeSheet()
    if (props.onPick) props.onPick(id)
    else client.insertText(`/${id} `)
  }
  return (
    <Sheet title={KERNEL_COMMAND_NAMES.help} onClose={client.closeSheet}
      search={<input
        class="sheet-search"
        type="search"
        placeholder="Search commands"
        aria-label="Search commands"
        value={filter()}
        onInput={(event) => setFilter(event.currentTarget.value)}
      />}
    >
      {/* Focus opens on the list, as the Sessions sheet does: a focused field
          raises the phone keyboard over the list the sheet exists to show. */}
      <div role="list" aria-label="Commands" tabIndex={-1} data-autofocus>
        <Key each={groups()} by="kind">
          {(group) => (
            <>
              <div class="sheet-section">{group().title}</div>
              <Key each={group().commands} by="id">
                {(command) => (
                  <SheetRow label={`/${command().id}`} detail={command().detail} onClick={() => pick(command().id)} />
                )}
              </Key>
            </>
          )}
        </Key>
        <Show when={groups().length === 0}>
          <SheetRow label="No command matches" detail="Try a shorter word." />
        </Show>
      </div>
    </Sheet>
  )
}
