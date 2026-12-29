import type { accountStateReading } from "../../../protocol/client/auth/auth-status-state.js"
import type { Accessor } from "solid-js"
import type { FilteredResult } from "../../components/modal/select/modal-select-types.js"
import type { PersistedSettingDefinition } from "../../../orchestration/config/schema/setting-definitions.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"

/** One item of a multiselect row. The id is the durable identity the row's
 *  toggle callback writes against; the label is what the list shows. */
interface SettingsMultiselectOption {
  id: string
  label: string
  description?: string
  category?: string
}

/** The outcome of one edit submission. Validation and the durable write both
 *  happen inside the row's callback, so the modal never learns a setting's
 *  rules: it only keeps the editor open and shows the reported error. */
export type SettingsEditResult = { ok: true } | { ok: false; error: string }

/** The editing contract of an edit row. */
export interface SettingsEditSpec {
  /** A profile change ends the draft even if the row stays visible. */
  readonly profileId?: string
  /** Explanation shown above the input. */
  hint: string
  /** The value the input shows as placeholder while the draft is empty. */
  current: Accessor<string>
  /** The text the editor opens with. */
  initialDraft: () => string
  /** Display transform that preserves draft characters in order and may insert presentation characters. */
  formatDraft?: (draft: string) => string
  /** Rejects typed text when it returns "". */
  sanitizeInput?: (text: string) => string
  /** Drops the paste when it returns "". */
  sanitizePaste?: (text: string) => string
  /** Validation returns synchronously. A promise represents the durable write, whose failure restores the saved value. */
  submit: (draft: string) => SettingsEditResult | Promise<SettingsEditResult>
}

interface SettingsSingleSelectOptionBase {
  id: string
  label: string
  description?: string
  category?: string
}

interface SettingsSingleSelectHotkey {
  /** Plain key-event name (no modifiers), e.g. "r". Only meaningful on rows
   *  with `filterable: false`; on filterable rows letters type the filter. */
  key: string
  hint: string
  available?: (optionId: string) => boolean
  run: (optionId: string) => void
}

type SettingsSingleSelectOption =
  | (SettingsSingleSelectOptionBase & { kind: "choice" })
  | (SettingsSingleSelectOptionBase & { kind: "action"; edit: SettingsEditSpec })

interface InteractiveRow {
  id: string
  label: string
  /** One-line meaning of this setting, shown in the footer while the row is
   *  selected. */
  description?: string
  /** Task terms from the catalog that the name and description do not cover. */
  keywords?: string
  valueTone?: Accessor<"primary" | "textMuted" | undefined>
  account?: Accessor<ReturnType<typeof accountStateReading>>
  /** What overrides the stored switch for this run, shown in the footer. */
  override?: Accessor<string | undefined>
  tokens?: readonly string[]
  /** The controls inside this row's own view. No list shows them, and a settings search finds each one. */
  finds?: readonly (SettingsRow & { readonly topic: string })[]
  /** What the row's value applies to, shown beside its name: a chat scope,
   *  or the name of the project or the profile the row edits. Undefined for a row that
   *  applies to every project (PI-INTERACTION-199). */
  scopeMark?: Accessor<string | undefined>
  /** Why the authored value could not be applied as written. The row is
   *  marked [!], and the footer states this reason while the row is
   *  selected. */
  warning?: string
  /** The reason this row cannot act right now, if any. Availability is a state
   *  of every interactive row, not a row kind: an unavailable row still takes
   *  the cursor, shows N/A in the value column, reports this reason in the
   *  footer, and refuses activation. */
  unavailableReason?: Accessor<string | undefined>
  /** The reason the person cannot change this row now, while its value is
   *  known. A locked row shows its value without step arrows, states this
   *  reason in the footer, and refuses activation. */
  lockedReason?: Accessor<string | undefined>
  /** True while the row shows the value of the previous chat's profile. It looks unchanged, because the frame says that
   *  the modal updates, and every action on it waits. */
  waiting?: Accessor<boolean>
}

/** Why this row refuses activation now, if it does. */
export function refusalReason(row: Pick<InteractiveRow, "unavailableReason" | "lockedReason">): string | undefined {
  return row.unavailableReason?.() ?? row.lockedReason?.()
}

export type SettingsRow =
  | (InteractiveRow & { kind: "cycle"; value: Accessor<string>; onActivate: () => void; onStep?: (direction: -1 | 1) => void })
  | (InteractiveRow & { kind: "edit"; value: Accessor<string>; edit: SettingsEditSpec })
  | (InteractiveRow & { kind: "picker"; value: Accessor<string>; onActivate: () => void })
  | (InteractiveRow & { kind: "action"; value: Accessor<string>; onActivate: () => void })
  | (InteractiveRow & { kind: "confirmation"; message: string; actionLabel: string; onConfirm: () => void })
  | (InteractiveRow & { kind: "group"; rows: Accessor<readonly SettingsRow[]> })
  | (InteractiveRow & { kind: "navigation"; onActivate: () => void })
  | (InteractiveRow & {
      kind: "multiselect"
      value: Accessor<string>
      options: Accessor<readonly SettingsMultiselectOption[]>
      selectedIds: Accessor<readonly string[]>
      /** Writes the item immediately; the subview stays open. */
      onToggle: (optionId: string) => void
    })
  | (InteractiveRow & {
      kind: "single-select"
      value: Accessor<string>
      options: Accessor<readonly SettingsSingleSelectOption[]>
      currentId: Accessor<string | undefined>
      hotkeys?: readonly SettingsSingleSelectHotkey[]
      /** Default true. False drops the type-to-filter line and frees plain
       *  letters for row hotkeys; use for short fixed lists. */
      filterable?: boolean
      onSelect: (optionId: string) => void
    })

/** A global search result also shows the topic the control belongs to. */
export type SettingsVisibleRow = SettingsRow & { readonly topic?: string }

export interface CycleRowActions {
  onActivate: () => void
  onStep: (direction: -1 | 1) => void
}

export function cycleRowActions(step: (direction: -1 | 1) => void): CycleRowActions {
  return { onActivate: () => step(1), onStep: step }
}

export type SettingsSelectionConfirmation = {
  kind: "confirmation"; label: string; message: string; actionLabel: string; choice: "confirm" | "cancel"
} & (
  | { phase: "loading"; candidates?: never; selectedId?: never; error?: never; pending?: never }
  | { phase: "preview-error"; error: string; candidates?: never; selectedId?: never; pending?: never }
  | { phase: "ready"; pending: boolean; candidates?: readonly { id: string; displayName: string }[]; selectedId?: string; error?: string }
)

/** What a view with a list shows: `navigationRevision` changes when the person moves its highlight or edits its query. */
export type SettingsView =
  | { kind: "list"; navigationRevision?: number; label?: string; back?: () => void; presentation: TextEditorPresentation; rows: readonly SettingsVisibleRow[] }
  | { kind: "edit"; label: string; hint: string; presentation: TextEditorPresentation; current: string; action?: boolean; saving?: boolean; error?: string }
  | { kind: "multiselect"; navigationRevision?: number; label: string; presentation: TextEditorPresentation; result: FilteredResult<string>; cursor: number; selectedIds: readonly string[] }
  | { kind: "single-select"; navigationRevision?: number; label: string; presentation: TextEditorPresentation; filterable: boolean; result: FilteredResult<string>; cursor: number; currentId?: string; hotkeyHint?: string }
  | { kind: "confirmation"; label: string; message: string; actionLabel: string; choice: "confirm" | "cancel" }
  | SettingsSelectionConfirmation

type SimpleDefinition = PersistedSettingDefinition & {
  readonly presentation: Extract<PersistedSettingDefinition["presentation"], { kind: "simple-boolean" | "simple-enum" }>
}

interface SimpleSettingRowAdapter {
  read: (definition: SimpleDefinition) => boolean | string
  write: (definition: SimpleDefinition, value: boolean | string) => { ok: true } | { ok: false; error: { message: string } }
  showFeedback: (feedback: { message: string; variant: "success" | "error" }) => void
}

/** A plain cycle row for a simple setting: the catalog row's id, name,
 *  description, and scope mark, stepping through the definition's values. Its
 *  feedback names the row as the catalog does. */
export function simpleSettingRow(definition: SimpleDefinition, row: Pick<InteractiveRow, "id" | "label" | "scopeMark"> & { readonly description: string }, adapter: SimpleSettingRowAdapter): SettingsRow {
  const presentation = definition.presentation
  const valueTone: NonNullable<InteractiveRow["valueTone"]> = () => {
    const current = adapter.read(definition)
    if (typeof current === "boolean") return current ? "primary" : "textMuted"
    return current === "on" ? "primary" : current === "off" ? "textMuted" : undefined
  }
  const formatEnumValue = (current: string): string => presentation.kind === "simple-enum"
    ? presentation.valueLabels?.[current] ?? current.replace(/^./, (character) => character.toUpperCase())
    : ""
  const value = (): string => {
    const current = adapter.read(definition)
    if (presentation.kind === "simple-boolean") return current === true ? "On" : "Off"
    if (presentation.valueFormat === "yes-no") return current === presentation.values[1] ? "On" : "Off"
    return typeof current === "string" ? formatEnumValue(current) : ""
  }
  const step = (direction: -1 | 1): void => {
    const current = adapter.read(definition)
    const next = presentation.kind === "simple-boolean"
      ? current !== true
      : presentation.values[((presentation.values.indexOf(typeof current === "string" ? current : "") + direction) % presentation.values.length + presentation.values.length) % presentation.values.length]
    if (next === undefined) return
    const result = adapter.write(definition, next)
    if (!result.ok) {
      adapter.showFeedback({ message: `${row.label} update failed: ${result.error.message}`, variant: "error" })
      return
    }
    const message = presentation.kind === "simple-boolean"
      ? `${row.label} ${next ? "on" : "off"}`
      : `${row.label} set to ${formatEnumValue(typeof next === "string" ? next : "")}`
    adapter.showFeedback({ message, variant: "success" })
  }
  return { kind: "cycle", id: row.id, label: row.label, description: row.description, ...(row.scopeMark === undefined ? {} : { scopeMark: row.scopeMark }), value, valueTone, ...cycleRowActions(step) }
}
