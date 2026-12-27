import { For } from "solid-js"

import { useClient } from "../../client-context.js"
import { modKeyLabel } from "../../controls/mod-key.js"
import { SHORTCUT_GROUPS } from "./shortcuts.js"
import { Sheet } from "../sheet.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

/** Every key the client answers, from the one table the shell acts on. */
export function ShortcutsSheet() {
  const client = useClient()
  const mod = modKeyLabel(navigator.platform)
  return (
    <Sheet title={KERNEL_COMMAND_NAMES.shortcuts} onClose={client.closeSheet}>
      <For each={SHORTCUT_GROUPS}>{(group) => (
        <section>
          <div class="sheet-section">{group.title}</div>
          <div class="shortcut-list" role="list" aria-label={group.title}>
            <For each={group.rows}>
              {(shortcut) => (
                <div class="sheet-row shortcut-row" role="listitem">
                  <span class="sheet-row-main"><span class="sheet-row-label">{shortcut.label}</span></span>
                  <span class="shortcut-keys">
                    <For each={shortcut.keys}>{(key) => <kbd>{key === "Mod" ? mod : key}</kbd>}</For>
                  </span>
                </div>
              )}
            </For>
          </div>
        </section>
      )}</For>
    </Sheet>
  )
}
