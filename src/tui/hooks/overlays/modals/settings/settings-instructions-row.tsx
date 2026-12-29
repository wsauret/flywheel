/** @jsxImportSource @opentui/solid */

import { createMemo, createSignal, type Accessor } from "solid-js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { PROMPT_SECTION_RESULTS, promptSectionsSummary, promptSectionState } from "../../../../../protocol/settings/prompt-section-copy.js"
import { changePromptSections, PROMPT_SECTION_SWITCHES, promptSectionsOff, type PromptSectionChange, type PromptSectionSwitch } from "../../../../../protocol/settings/prompt-sections.js"
import type { SettingCatalogRow } from "../../../../../protocol/settings/setting-catalog.js"
import type { ModalContext, ModalHandle } from "../../../../components/modal-stack.js"
import { createModalScrollController } from "../../../../components/modal/scroll/modal-scroll-controller.js"
import { offersRetry } from "../../../../components/modal/reading-retry.js"
import { createListModalKeys } from "../../../../components/modal/select/modal-list-keys.js"
import { INSTRUCTIONS_RETRY_KEY, InstructionsModal } from "../../../../modals/settings/instructions-modal.js"
import type { SettingsRow } from "../../../../modals/settings/settings-modal-types.js"
import { useInstructionTexts, type InstructionTextsClient } from "./use-instruction-texts.js"
import type { SettingsStore } from "../../../state/create-settings-store.js"

interface InstructionSwitches {
  readonly row: SettingsRow
  readonly open: (first: PromptSectionSwitch) => void
}

/** Owns the view of the nine switches of the built-in instructions, which `open` puts over the modal in front, and
 *  builds the Settings row that opens it. A settings search also finds each switch, and opens the view on it
 *  (PI-INTERACTION-205). */
export function createInstructionSwitches(input: {
  /** The catalog row this row presents. */
  readonly row: Pick<SettingCatalogRow, "id" | "label" | "description"> & { readonly scopeMark: Accessor<string | undefined> }
  readonly settings: Pick<SettingsStore, "disabledPromptSections" | "changePromptSections">
  readonly pendingReason: Accessor<string>
  /** The chat whose text the view shows: the one in front, or the one that started the session in front. */
  readonly chatId: Accessor<string | undefined>
  readonly client: InstructionTextsClient
  readonly modal: Pick<ModalContext, "push" | "clear">
  readonly onNotice: (message: string) => void
  readonly onRefused: (message: string) => void
}): InstructionSwitches {
  const { row, settings, modal, client, chatId } = input
  const [pending, setPending] = createSignal<readonly PromptSectionChange[]>([])
  // The configuration is unpublished while the runtime restarts. An open view stays as it was meanwhile (PI-INTERACTION-062).
  const saved = createMemo<readonly string[]>((held) => settings.disabledPromptSections() ?? held, [])
  /** The saved list after the changes that are still being saved, so a quick second press turns the first one back. */
  const intended = createMemo(() => pending().reduce(changePromptSections, saved()))
  const saving = (id: PromptSectionSwitch): boolean => promptSectionsOff(intended()).includes(id) !== promptSectionsOff(saved()).includes(id)

  async function save(change: PromptSectionChange): Promise<void> {
    setPending((changes) => [...changes, change])
    try {
      const result = await settings.changePromptSections(change)
      if (!result.ok) throw result.error
      if (result.notice !== undefined) input.onNotice(result.notice)
    } catch (error) {
      input.onRefused(errorMessage(error))
    } finally {
      setPending((changes) => changes.filter((candidate) => candidate !== change))
    }
  }
  function toggle(id: PromptSectionSwitch): void {
    const { on, held } = promptSectionState(id, intended())
    if (held === undefined) void save({ kind: "turn", id, on: !on })
  }
  function turnAllOn(): void {
    if (promptSectionsOff(intended()).length > 0) void save({ kind: "all-on" })
  }

  function open(first: PromptSectionSwitch): void {
    const [selected, setSelected] = createSignal(first)
    const textScroll = createModalScrollController()
    // The view owns its reading, so a closed view reads nothing.
    let texts: ReturnType<typeof useInstructionTexts> | undefined
    function retry(): boolean {
      if (texts === undefined || !offersRetry(texts.held())) return false
      void texts.refresh()
      return true
    }
    function act(key: string): boolean {
      switch (key) {
        case "space": toggle(selected()); return true
        case "a": turnAllOn(); return true
        case INSTRUCTIONS_RETRY_KEY: return retry()
        case "left": handle.close(); return true
        case "pageup": textScroll.pageBy(-1); return true
        case "pagedown": textScroll.pageBy(1); return true
        default: return false
      }
    }
    const handle: ModalHandle = modal.push(() => {
      const reading = useInstructionTexts(client, chatId, saved)
      texts = reading
      return <InstructionsModal selected={selected()} disabled={saved()} saving={saving} texts={reading.held()} onRetry={retry} textScroll={textScroll}
        onSelect={setSelected} onToggle={toggle} onAllOn={turnAllOn} onBack={() => handle.close()} onClose={() => modal.clear()} />
    }, {
      onKey: createListModalKeys({
        rows: () => PROMPT_SECTION_SWITCHES,
        cursor: () => PROMPT_SECTION_SWITCHES.findIndex(({ id }) => id === selected()),
        setCursor: (index) => { const section = PROMPT_SECTION_SWITCHES[index]; if (section) setSelected(section.id) },
        onSelect: () => toggle(selected()),
        onClose: () => modal.clear(),
        selectable: () => true,
        extra: (event) => {
          if (event.ctrl || event.meta || !act(event.name.toLowerCase())) return false
          event.preventDefault?.()
          return true
        },
      }),
    })
  }

  const unavailableReason = () => settings.disabledPromptSections() === undefined ? input.pendingReason() : undefined
  return {
    open,
    row: {
      kind: "picker", id: row.id, label: row.label, description: row.description, scopeMark: row.scopeMark, unavailableReason,
      value: () => promptSectionsSummary(saved()),
      onActivate: () => open("publishing"),
      finds: PROMPT_SECTION_RESULTS.map(({ id, label, description, topic, section }) => ({
        kind: "picker", id, label, description, topic, unavailableReason,
        valueTone: () => promptSectionState(section, saved()).on ? "primary" : "textMuted",
        value: () => promptSectionState(section, saved()).on ? "On" : "Off",
        onActivate: () => open(section),
      })),
    },
  }
}