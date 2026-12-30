import { createMemo, onCleanup, onMount, untrack, type Accessor } from "solid-js"

import { hold, IDLE, readingOf, type Held } from "../../../../../src/protocol/runtime/reading.js"
import { settingScopeMark } from "../../../../../src/protocol/client/format.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import { DEFAULT_HEADER_TABS, type HeaderChange } from "../../../../../src/protocol/client/session/header/header-choice.js"
import { headerRowWords, type HeaderRow } from "../../../../../src/protocol/client/session/header/header-composition.js"
import { settingCatalogRow } from "../../../../../src/protocol/settings/setting-catalog.js"
import { sessionLocationOf } from "../../../client/session/view-state.js"
import { parseSettingNumber } from "../../../client/settings-actions.js"
import type { WorkspaceSettings } from "../../../client/session-settings.js"
import type { ClientContextValue } from "../../client-context.js"
import { keyedRows } from "../../controls/keyed-rows.js"
import { createReorder } from "../../toolbar/readings/reorder.js"
import { SettingRow, SheetField, SheetSwitch } from "../controls.js"
import { ReadingView, Sheet } from "../sheet.js"
import { createSettingRowState } from "./setting-rows.js"

/** One line of the editor's list. Both groups are one list, so a reading keeps
 *  its element, and its switch the focus, as it moves between them. */
type Entry = GroupEntry | ReadingEntry
interface GroupEntry { readonly kind: "group"; readonly id: "shown" | "not-shown" }
interface ReadingEntry { readonly kind: "reading"; readonly id: string; readonly shown: boolean; readonly row: HeaderRow }

/** The key of an entry names its kind, so an accessor never changes kind. */
const isReading = (entry: Accessor<Entry>): entry is Accessor<ReadingEntry> => untrack(entry).kind === "reading"
const entryKey = ({ kind, id }: Entry) => `${kind}:${id}`

const GROUP_NAMES = { shown: "Shown, left to right", "not-shown": "Not shown" } as const

/** Opens the header editor, for the header command, the Header row in Settings,
 *  and the header's own list of the readings that it has no room for. The
 *  header previews every chosen reading while the editor is open. */
export function openHeaderEditor(client: ClientContextValue): void {
  client.openLocalSheet(() => {
    const { rows, move, hidden, setEditing, backdrop } = client.header
    onMount(() => setEditing(true))
    onCleanup(() => setEditing(false))
    const project = createMemo(() => sessionLocationOf(client.state(), client.stack?.placement()?.project).project)
    const settings = createSettingRowState(client)
    // The header belongs to the project, so the editor waits for no chat's profile before it shows. Its writes do wait
    // for the shown chat's settings, so the frame says what those say.
    const saved = createMemo<Held<WorkspaceSettings>>((previous) => {
      const { settings: value, panelSettings } = client.state()
      const shown = readingOf(panelSettings)
      return hold(previous, "project", value === undefined ? shown : { kind: "ready", value, newer: shown.kind === "ready" ? shown.newer : shown })
    }, IDLE)
    const change = (next: HeaderChange) => settings.apply({ kind: "change-header", change: next })
    const chosen = createMemo(() => rows().chosen.map(({ id }) => id))
    const entries = createMemo((): readonly Entry[] => {
      const group = (id: GroupEntry["id"], members: readonly HeaderRow[]): readonly Entry[] =>
        members.length === 0 ? [] : [{ kind: "group", id }, ...members.map((row): Entry => ({ kind: "reading", id: row.id, shown: id === "shown", row }))]
      return [...group("shown", rows().chosen), ...group("not-shown", rows().others)]
    })
    const elements = new Map<string, HTMLElement>()
    const reorder = createReorder({ axis: "y", ids: chosen, element: (id) => elements.get(id), waiting: settings.waiting, move })
    /** Moves a reading one place, for the arrow keys on its handle. */
    const step = (id: string, by: 1 | -1) => {
      const at = chosen().indexOf(id)
      if (by === -1 && at > 0) move(id, chosen()[at - 1] ?? null)
      else if (by === 1 && at < chosen().length - 1) move(id, chosen()[at + 2] ?? null)
    }

    const Reading = (props: { readonly entry: ReadingEntry }) => {
      const row = () => props.entry.row
      const id = props.entry.id
      return (
        <div ref={(element) => { elements.set(id, element) }} class="sheet-row header-row"
          classList={{ "header-row-shown": props.entry.shown, "header-row-held": reorder.held(id) }} style={{ order: reorder.order(id) }}>
          <button type="button" class="header-row-handle" aria-label={`Move ${row().label}, ${chosen().indexOf(id) + 1} of ${chosen().length}`} title="Drag to move, or use the arrow keys" aria-disabled={settings.waiting() || undefined}
            // The page would read a sideways drag as a swipe back.
            on:touchstart={(event: TouchEvent) => event.stopPropagation()}
            onPointerDown={(event) => reorder.press(id, event)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
              event.preventDefault()
              step(id, event.key === "ArrowUp" ? -1 : 1)
            }}
          ><span aria-hidden="true">⠿</span></button>
          <span class="sheet-row-main">
            <span class="sheet-row-label">{row().label}</span>
            <span class="sheet-row-detail">{headerRowWords(row(), !hidden[0]().includes(id))}</span>
          </span>
          <SheetSwitch label={row().label} on={props.entry.shown} waiting={settings.waiting()}
            working={settings.writing({ kind: "change-header", change: { kind: "add", id } }) || settings.writing({ kind: "change-header", change: { kind: "remove", id } })}
            onChange={(on) => { void change({ kind: on ? "add" : "remove", id }) }} />
        </div>
      )
    }
    const render = (entry: Accessor<Entry>) => {
      if (isReading(entry)) return <Reading entry={entry()} />
      const group = untrack(entry)
      return group.kind === "group" && <div class={`sheet-section header-group-${group.id}`}>{GROUP_NAMES[group.id]}</div>
    }

    return (
      <Sheet fill title={KERNEL_COMMAND_NAMES.header} mark={settingScopeMark(settingCatalogRow("header").scope, { project: project(), profile: undefined })} onClose={client.closeSheet} backdrop={backdrop[0]()} footer={
        <button class="ghost-text" aria-disabled={settings.waiting() || undefined} onClick={() => {
          if (settings.waiting()) return
          void change({ kind: "reset" })
          void settings.apply({ kind: "set-header-tabs", count: DEFAULT_HEADER_TABS })
        }}>Reset to default</button>
      }>
        <ReadingView of={saved()} what="the settings" onRetry={() => { void client.actions.rereadShown() }}>{(current) => <>
          <div class="header-rows" {...reorder.list} ref={(parent) => keyedRows(parent, entries, entryKey, render)} />
          <div class="sheet-section">Terminal</div>
          <SettingRow label="Tabs always shown" detail="Fewer tabs leave more room for widgets in the terminal." problem={settings.problem("header-tabs")}>
            <SheetField label="Tabs always shown" value={String(current().headerTabs)} inputMode="numeric" waiting={settings.waiting()} working={settings.busy("header-tabs")}
              validate={(draft) => (Number.isSafeInteger(parseSettingNumber(draft)) ? undefined : "Enter a whole number, 0 or more.")}
              onCommit={(draft) => settings.apply({ kind: "set-header-tabs", count: parseSettingNumber(draft) })} />
          </SettingRow>
        </>}</ReadingView>
      </Sheet>
    )
  })
}
