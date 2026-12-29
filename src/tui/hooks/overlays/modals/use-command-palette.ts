import type { Accessor, JSX } from "solid-js"
import { batch, createMemo, createSignal } from "solid-js"
import type { CommandPaletteState } from "../../../modals/command-palette-types.js"
import { commandsToOptions, searchCommandOptions } from "../../../commands/command-catalog.js"
import type { CommandSpec } from "../../../commands/command-types.js"
import { createControlledTextEditor, SINGLE_LINE_TEXT_ENTRY_POLICY } from "../../../terminal/keymap/text-entry.js"
import { createListModalKeys } from "../../../components/modal/select/modal-list-keys.js"
import { flattenWithCategories } from "../../../components/modal/select/modal-select-helpers.js"
import type { ModalContext } from "../../../components/modal-stack.js"
import { createKeyedListSelection } from "../../../components/modal/select/create-keyed-list-selection.js"

interface CommandPaletteDeps {
  modal: ModalContext
  renderModal: () => JSX.Element
  /** Built-in catalog, republished when capability contributions change. */
  commands: Accessor<readonly CommandSpec[]>
  onActivate: (slashText: string) => void
}

export interface CommandPaletteHook {
  commandPaletteState: () => CommandPaletteState
  openCommandPalette: () => void
  handleRowClick: (rowIndex: number) => void
}

export function useCommandPalette(deps: CommandPaletteDeps): CommandPaletteHook {
  const [query, setQuery] = createSignal("")
  const editor = createControlledTextEditor({
    value: query,
    setValue: (value) => { batch(() => { setQuery(value); selection.select(0) }) },
    policy: SINGLE_LINE_TEXT_ENTRY_POLICY,
  })

  const options = createMemo(() => commandsToOptions(deps.commands()))
  const currentResult = createMemo(() => flattenWithCategories(searchCommandOptions(options(), query()), false))
  const selection = createKeyedListSelection(() => currentResult().rows.map((row) => row.id))

  function commandPaletteState(): CommandPaletteState {
    return { presentation: editor.presentation(), cursor: selection.cursor(), navigationRevision: selection.revision(), result: currentResult() }
  }

  function reset(): void {
    batch(() => { setQuery(""); selection.reset() })
    editor.resetEphemeralState({ cursor: 0 })
  }

  function close(): void {
    reset()
    deps.modal.clear()
  }

  function openCommandPalette(): void {
    reset()
    deps.modal.replace(deps.renderModal, { onKey: handleKey, onPaste: handlePaste, onClose: reset })
  }

  function activateRow(rowIndex: number): void {
    const row = currentResult().rows[rowIndex]
    if (!row || row.kind !== "option") return
    if (row.option.disabled || !selection.claim(rowIndex)) return
    close()
    deps.onActivate(row.option.value)
  }

  const handleKey = createListModalKeys({
    rows: () => currentResult().rows,
    cursor: selection.cursor,
    setCursor: selection.select,
    onSelect: activateRow,
    onClose: close,
    textInput: (evt) => { editor.handleKey(evt) },
  })

  function handlePaste(text: string): void { editor.handlePaste(text) }

  return {
    commandPaletteState,
    openCommandPalette,
    handleRowClick: activateRow,
  }
}
