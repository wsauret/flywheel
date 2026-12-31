import { shownOf } from "../../../../../src/protocol/runtime/reading.js"
import { HOST_ACTION_NAMES } from "../../../../../src/protocol/client/host/host-action-names.js"
import { Key } from "@solid-primitives/keyed"
import { scrollEdges } from "../../controls/scroll-edges.js"
import { createEffect, createMemo, createSignal, on, Show } from "solid-js"

import type { BuiltInCommandDescriptor } from "../../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { CAPABILITIES_DETAIL } from "../../../../../src/protocol/client/capabilities.js"
import { moduleMenuRows } from "../../sheets/modules/module-menu-rows.js"
import { catalogSummary, commandDetail, COMMAND_MENU_SECTIONS } from "../../../client/commands/command-choices.js"
import { searchCommands } from "../../../../../src/protocol/settings/setting-catalog.js"
import type { PanelSettings } from "../../../client/session-settings.js"
import { sessionNoun, summaryOf } from "../../../client/session/view-state.js"
import { offeredSessionControls } from "../../../../../src/protocol/client/work/session-controls.js"
import type { ClientContextValue } from "../../client-context.js"
import { copySessionId } from "../../sessions/copy/session-copy.js"
import { childCancelRequest } from "../../controls/child-cancel.js"
import { promptSessionRename, sessionDeleteRequest } from "../../sessions/session-actions.js"
import { createInPlaceSettingRows, createSettingRowState, type InPlaceSettingRow } from "../../sheets/settings/setting-rows.js"
import { commandReading, commandRefusal, offeredCommandGroups } from "../../sheets/commands/surfaces.js"
import "../../../styles/command-panel.css"

/** The composer's `/` panel: the command menu (PI-INTERACTION-017). A bare
 *  slash lists the catalog's top commands, then every setting that changes
 *  in place with its control, then the actions on the chat in front, then
 *  every other command, and a footer says how many commands typing searches.
 *  The runtime's command catalog names and orders every command and the
 *  setting catalog every setting (ARCH-PROTOCOL-037, ARCH-PROTOCOL-066);
 *  this panel adds only the actions on this session and host that no
 *  command covers, such as copying the session ID.
 *
 *  The current value sits right-aligned; toggles and settings change in
 *  place without closing the panel; commands show their descriptions; and the long tail of rows is `filterOnly`, hidden
 *  until the user types.
 *
 *  A row that needs the host, such as the editor's file picker, appears only
 *  when this host carries that command, and a command whose surface this
 *  host has no place for appears in
 *  no list. */

export interface PanelRow {
  readonly id: string
  readonly command?: string
  readonly topic?: string
  readonly label: string
  /** What a setting row applies to, after its name, when that is not every project (PI-INTERACTION-199). */
  readonly mark?: string | undefined
  /** Search text, shown beside a command or on hover for other rows. */
  readonly description?: string
  /** Current value, right-aligned in a secondary colour. */
  readonly value?: string
  /** True while the value waits on the runtime. */
  readonly valueBusy?: boolean
  /** Renders an in-place switch. Rows with a toggle keep the panel open. */
  readonly toggle?: boolean
  /** Steps the value through its choices, which the arrow keys and the
   *  chevrons around the value drive. */
  readonly cycle?: (direction: 1 | -1) => void
  /** Hidden from the bare panel; present once the user types. */
  readonly filterOnly?: boolean
  /** Words a search matches besides the label and description, such as a
   *  command's slash token, so "/bg" finds Agents and commands. */
  readonly keywords?: readonly string[]
  /** The slash tokens that name this row exactly. A query equal to one ranks
   *  this row first, so "/model" picks Models, never a row whose name merely
   *  starts with the word. */
  readonly tokens?: readonly string[]
  /** Acting on the row leaves the panel open, for settings that flip in place
   *  and for a row that writes the draft itself. */
  readonly keepOpen?: boolean
  /** True while the row's action waits on the runtime. Only a row that stays
   *  open after it acts can show it; another control for the same action,
   *  such as the composer's Interrupt, shows it for a row that closes. */
  readonly working?: boolean
  /** The row shows the last chat's value until the shown chat's arrives, so its value does not change. */
  readonly waiting?: boolean
  readonly run: () => void
}

export interface PanelGroup {
  readonly title: string
  readonly rows: readonly PanelRow[]
}

interface PanelDeps {
  readonly client: ClientContextValue
  /** The text after the leading slash, or undefined when the panel is closed. */
  readonly query: () => string | undefined
  /** Clears the draft, which closes the panel. */
  readonly close: () => void
  /** The composer owns the draft, including completion and restoration on refusal. */
  readonly chooseCommand?: (token: string, complete: boolean) => void
}

/** One in-place setting as a panel row, steering the same value and write as
 *  its Settings row. A number is typed in Settings, so it opens there. */
function settingRow({ id, model, keywords, tokens, topic }: InPlaceSettingRow, client: ClientContextValue): PanelRow {
  const shown = model.read()
  const openSettings = () => client.openSheet("settings", { kind: "setting", label: shown.label })
  // The problem leads the hover text, because it says why the value may not be in force.
  const row = {
    id: `setting:${id}`, label: shown.label, mark: shown.mark, topic,
    description: [shown.problem, shown.detail].filter(Boolean).join(" · "), working: shown.working, waiting: shown.waiting,
    ...(keywords ? { keywords: [keywords] } : {}), ...(tokens ? { tokens } : {}),
  }
  switch (model.kind) {
    case "switch": {
      const { on: switchedOn, disabled, set } = model.read()
      return { ...row, toggle: switchedOn, keepOpen: true, run: () => { if (!disabled && !shown.waiting) set(!switchedOn) } }
    }
    case "choice": {
      const { value, options, picker } = model.read()
      const at = options.findIndex((option) => option.value === value)
      if (picker) return { ...row, value: options[at]?.label ?? value, run: openSettings }
      const cycle = (direction: 1 | -1) => {
        if (shown.waiting) return
        const next = options[(at + direction + options.length) % options.length]
        if (next !== undefined && next.value !== value) next.select()
      }
      return { ...row, value: options[at]?.label ?? value, cycle, keepOpen: true, run: () => cycle(1) }
    }
    case "picker": {
      const { text, open } = model.read()
      return { ...row, value: text, run: open }
    }
    case "field":
      return { ...row, value: model.read().text, run: openSettings }
  }
}

/** Every row the panel can show, grouped and ordered. Assembled fresh from the
 *  view state on each read so values and toggles are always current. */
function buildGroups(deps: PanelDeps, settingRows: () => readonly InPlaceSettingRow[]): readonly PanelGroup[] {
  const { client } = deps
  const { actions } = client
  const state = client.state()
  const sessionId = state.sessionId
  const selectedSession = summaryOf(state, sessionId)
  const offered = offeredSessionControls(selectedSession, state.interruptible)
  // A child's rows differ from a listed session's; its actions are read as
  // one list so the row checks stay string checks.
  const childActions: readonly string[] | undefined = selectedSession && selectedSession.kind !== "chat" ? selectedSession.admittedActions ?? [] : undefined
  /** What the rows call the open session: its kind, so a workflow is never
   *  named a subagent or a session. */
  const noun = sessionNoun(selectedSession?.kind)
  const writeClipboardText = client.host.capabilities.writeClipboardText
  /** A row for a host command, or nothing when this host lacks it. */
  const hostRow = (id: string, row: Omit<PanelRow, "run">): PanelRow[] =>
    actions.hasHostCommand(id) ? [{ ...row, run: () => actions.runHostCommand(id) }] : []

  /** A row this view refuses keeps the panel and the draft, and says why,
   *  the way a typed token's refusal does. */
  const refused = (notice: string) => ({ keepOpen: true, run: () => client.report("warning", notice) })
  const catalog = offeredCommandGroups(client)

  /** A catalog command as its descriptor states it. It runs the way a typed
   *  token does, is refused where a typed token is, and counts as a use the
   *  same way. */
  const commandRow = (command: BuiltInCommandDescriptor, shortcut?: PanelRow): PanelRow[] => {
    const surface = command.opens === undefined ? undefined : client.surface(command.opens)
    if (surface?.listed?.() === false) return []
    const reading = shortcut ? undefined : commandReading(client, command)
    const refusal = commandRefusal(client, command)
    return [{
      ...shortcut,
      label: command.title,
      description: command.description,
      id: `command:${command.id}`,
      command: command.id,
      tokens: [command.id, ...command.aliases],
      ...(reading === undefined ? {} : { value: reading.text, ...(reading.busy ? { valueBusy: true } : {}) }),
      ...(command.menu === undefined && !shortcut ? { filterOnly: true } : {}),
      ...(refusal === undefined ? {
        run: () => actions.invokeCommand(command.id),
      } : refused(refusal)),
    }]
  }

  // A shortcut supplies the position and current setting, not a second
  // route around the command's availability, invocation and usage count.
  const shortcuts = new Set<string>()
  const settings = shownOf(state.panelSettings) === undefined ? [] : settingRows().flatMap(entry => {
    const row = settingRow(entry, client)
    const tokens = row.tokens
    if (!tokens) return [row]
    const command = Object.values(catalog).flat().find(candidate => tokens.includes(candidate.id))
    if (!command) return []
    shortcuts.add(command.id)
    return commandRow(command, row)
  })
  const commandRows = (commands: readonly BuiltInCommandDescriptor[]) =>
    commands.flatMap(command => shortcuts.has(command.id) ? [] : commandRow(command))

  // The actions on the session in front that no command covers.
  const session: PanelRow[] = [
    ...(sessionId === undefined || writeClipboardText === undefined ? [] : [{
      id: "copy-session-id",
      label: `Copy ${noun} ID`,
      description: `Copy this ${noun}'s full debugging identifier`,
      keywords: ["chat", "session"],
      run: () => { void copySessionId(writeClipboardText, client.report, sessionId) },
    }]),
    // Interrupt for every session kind while a turn runs (PI-INTERACTION-043,
    // PI-AGENT-020). Cancel is terminal and exists only for a session that
    // answers a parent's tool call.
    ...(sessionId === undefined || offered.primary !== "interrupt" ? [] : [{
      id: "interrupt-session",
      label: HOST_ACTION_NAMES["flywheel.interrupt"],
      description: "Interrupt the running turn or agent; its work so far is kept and it can resume",
      run: () => actions.interrupt(),
    }]),
    ...(sessionId === undefined || !offered.stop ? [] : [{
      id: "stop-session",
      label: "Cancel",
      description: "Cancel this run for good. It cannot resume.",
      run: () => {
        void client.confirm(childCancelRequest(selectedSession?.title || sessionId, { kind: "subagent", interruptible: offered.primary === "interrupt" })).then((confirmed) => { if (confirmed) actions.stop(sessionId) })
      },
    }]),
    ...(sessionId === undefined || childActions !== undefined ? [] : [{
      id: "rename-chat",
      label: HOST_ACTION_NAMES["flywheel.renameSession"],
      description: "Give this session a name you will recognise",
      keywords: ["chat"],
      filterOnly: true,
      run: () => { void promptSessionRename(client, sessionId) },
    }]),
    ...(sessionId === undefined || (childActions !== undefined && !childActions.includes("session.delete")) ? [] : [{
      id: "delete-session",
      label: `Delete ${noun}`,
      description: `Remove this ${noun} permanently`,
      keywords: ["chat"],
      filterOnly: true,
      run: () => {
        void client.confirm(sessionDeleteRequest(selectedSession?.title ?? sessionId, noun))
          .then((confirmed) => { if (confirmed) actions.removeSession(sessionId) })
      },
    }]),
  ]

  // The actions on this client and host that no command covers.
  const host: PanelRow[] = [
    // The editor mentions files through its own dialog; every other host
    // through the composer's `@` picker.
    ...(actions.hasHostCommand("flywheel.addFiles")
      ? hostRow("flywheel.addFiles", { id: "mention-file", label: HOST_ACTION_NAMES["flywheel.addFiles"], description: "Put a project file's path into the next message", filterOnly: true, keywords: ["attach", "@"] })
      : [{ id: "mention-file", label: HOST_ACTION_NAMES["flywheel.addFiles"], description: "Put a project file's path into the next message", filterOnly: true, keywords: ["attach", "mention", "@"], keepOpen: true, run: () => client.openMentions() }]),
    ...(state.settings === undefined ? [] : [
      {
        id: "capabilities",
        label: "Capabilities",
        description: CAPABILITIES_DETAIL,
        value: `${state.settings.capabilitiesOn} of ${state.settings.capabilitiesTotal} on`,
        filterOnly: true,
        run: () => client.openSheet("capabilities"),
      },
    ]),
    ...moduleMenuRows(client, "panel"),
    ...hostRow("flywheel.showRuntimeLog", { id: "runtime-log", label: HOST_ACTION_NAMES["flywheel.showRuntimeLog"], description: "Open Flywheel's log", filterOnly: true }),
    { id: "reconnect", label: HOST_ACTION_NAMES["flywheel.reconnect"], description: "Reconnect to Flywheel", filterOnly: true, run: () => actions.reconnect() },
    // The version rides as the value because it is the first thing a report
    // needs and this row is where a person goes when something is wrong. The
    // runtime serves this client and refuses any other build, so its version
    // is the client's too.
    ...(actions.canOpenExternal ? [{
      id: "github-issue",
      label: "Open a GitHub issue",
      description: "Open a GitHub issue against Flywheel",
      filterOnly: true,
      ...(state.runtimeVersion === undefined ? {} : { value: state.runtimeVersion }),
      run: () => actions.openExternal("https://github.com/wsauret/flywheel/issues"),
    }] : []),
  ]

  const problems: PanelRow[] = state.settings === undefined || state.settings.configProblems.length === 0 ? [] : [{
    id: "config-problems",
    label: `${state.settings.configProblems.length} configuration problem${state.settings.configProblems.length === 1 ? "" : "s"}`,
    description: state.settings.configProblems.join(" · "),
    run: () => {
      const [first, ...rest] = state.settings?.configProblems ?? []
      if (first === undefined) return
      void client.confirm({ title: first, ...(rest.length === 0 ? {} : { detail: rest.join("\n") }), confirmLabel: "OK" })
    },
  }]

  return [
    // Problems first, because they explain why a row below may not be doing
    // what it says.
    { title: "Problems", rows: problems },
    { title: COMMAND_MENU_SECTIONS.top, rows: commandRows(catalog.top) },
    { title: "Settings", rows: settings },
    { title: COMMAND_MENU_SECTIONS.chat, rows: [...commandRows(catalog.chat), ...session] },
    { title: COMMAND_MENU_SECTIONS.rest, rows: [...commandRows(catalog.more), ...host, ...commandRows(catalog.rest)] },
  ].filter((group) => group.rows.length > 0)
}

export function createCommandPanel(deps: PanelDeps) {
  const [selectedId, setSelectedId] = createSignal<string>()
  let moved = false
  const settingState = createSettingRowState(deps.client)
  const current = (): PanelSettings => {
    const settings = shownOf(deps.client.state().panelSettings)
    if (settings === undefined) throw new Error("The command menu lists settings only once they are read")
    return settings
  }
  const settingRows = createInPlaceSettingRows(deps.client, settingState, current)
  let scroll: HTMLDivElement | undefined

  interface VisibleRow extends PanelRow {
    readonly flatIndex: number
    readonly section: string | undefined
  }

  const visible = createMemo((): readonly VisibleRow[] => {
    const query = deps.query()
    if (query === undefined) return []
    const rows = buildGroups(deps, settingRows).flatMap(group => group.rows.map(row => ({ row, title: group.title })))
    const searchable = rows.map(({ row, title }) => ({
      row, title, label: row.label, topic: row.topic ?? "", scopeMark: row.mark,
      tokens: row.tokens ?? [], keywords: row.keywords?.join(" ") ?? "", description: row.description ?? "",
    }))
    const ranked = !query.trim() ? searchable.filter(({ row }) => !row.filterOnly) : searchCommands(searchable, query)
    return ranked.map((item, flatIndex) => ({
      ...item.row,
      ...(item.row.command ? { label: `/${item.row.command}`, description: commandDetail(item, query) ?? "" } : {}),
      flatIndex,
      section: ranked[flatIndex - 1]?.title === item.title ? undefined : item.title,
    }))
  })
  const activeIndex = createMemo(() => visible().findIndex((row) => row.id === selectedId()))

  const open = () => visible().length > 0
  /** The catalog the bare panel is not showing, as one line that opens it:
   *  the commands the Commands sheet lists on this host. */
  const footer = () => {
    if ((deps.query() ?? "").trim() !== "") return undefined
    const { top, chat, more, rest } = offeredCommandGroups(deps.client)
    return catalogSummary([...top, ...chat, ...more, ...rest])
  }

  createEffect(on([deps.query, visible], ([query, rows], previous) => {
    if (query !== previous?.[0]) moved = false
    setSelectedId((id) => query === previous?.[0] && rows.some((row) => row.id === id) ? id : rows[0]?.id)
  }))

  // Keyboard focus stays in the composer, so the list cannot rely on native
  // focus scrolling: the active row is walked into view by hand.
  createEffect(() => {
    selectedId()
    activeIndex()
    scroll?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" })
  })

  const pick = (row: PanelRow, complete = false): void => {
    if (row.command && deps.chooseCommand) {
      const typed = deps.query() ?? ""
      deps.chooseCommand(row.tokens?.includes(typed.toLowerCase()) ? typed : row.command, complete)
      return
    }
    row.run()
    // A row that writes the draft itself keeps it, so only a plain action
    // still needs the draft cleared to close the panel.
    if (row.keepOpen !== true) deps.close()
  }

  /** Lets the composer's keydown hand the panel its keys first. True when the
   *  key was the panel's to handle. */
  const onKeyDown = (event: Pick<KeyboardEvent, "key" | "preventDefault"> & { shiftKey?: boolean }): boolean => {
    if (!open()) return false
    const rows = visible()
    if (event.key === "ArrowDown") {
      event.preventDefault()
      moved = true
      setSelectedId(rows[(activeIndex() + 1) % rows.length]?.id)
      return true
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      moved = true
      setSelectedId(rows[(activeIndex() - 1 + rows.length) % rows.length]?.id)
      return true
    }
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const row = rows[activeIndex()]
      const direction = event.key === "ArrowRight" ? 1 as const : -1 as const
      if (row?.toggle !== undefined) {
        // Directional rather than a blind flip: right means on, left means
        // off, and an arrow that would not change anything does nothing.
        event.preventDefault()
        if ((direction === 1) !== row.toggle) pick(row)
        return true
      }
      if (row?.cycle !== undefined) {
        event.preventDefault()
        row.cycle(direction)
        return true
      }
    }
    if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
      if (event.key === "Enter" && !moved && deps.query() === "" && deps.chooseCommand) return false
      const row = rows[activeIndex()]
      if (row) {
        if (event.key === "Tab" && !row.command) return false
        event.preventDefault()
        pick(row, event.key === "Tab")
        return true
      }
    }
    if (event.key === "Escape") {
      event.preventDefault()
      deps.close()
      return true
    }
    return false
  }

  const view = () => (
    <Show when={open()}>
      <div class="command-panel" role="listbox">
        <div class="panel-scroll scroll-edges" ref={(el) => { scroll = el; scrollEdges(el) }}>
          <div class="panel-scroll-content">
          {/* Row ids retain DOM identity through background updates and rank
              changes. Section headings ride on each run's first row, so a
              repeated group never merges away the global ranking. */}
          <Key each={visible()} by={(row) => row.id}>
            {(row) => (
              <>
                <Show when={row().section}>
                  {(title) => (
                    <>
                      <Show when={row().flatIndex > 0}><div class="panel-divider" /></Show>
                      <div class="panel-section">{title()}</div>
                    </>
                  )}
                </Show>
                <div
                  class="panel-row"
                  role="option"
                  aria-selected={row().id === selectedId()}
                  aria-busy={row().working || undefined}
                  aria-disabled={row().waiting || undefined}
                  data-active={row().id === selectedId()}
                  title={row().command ? undefined : row().description}
                  onMouseEnter={() => {
                    const query = deps.query()?.toLowerCase()
                    if (query && visible()[0]?.tokens?.includes(query)) return
                    setSelectedId(row().id)
                  }}
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(row())}
                >
                  <span class="panel-copy">
                    <span class="panel-label">{row().label}<Show when={row().mark}>{(mark) => <span class="panel-label-suffix"> · {mark()}</span>}</Show></span>
                    <Show when={row().command && row().description}>{description => <span class="panel-description"> {description()}</span>}</Show>
                  </span>
                  {/* One virtual column for whatever a row shows on the
                      right, so values and toggles end at the same edge. */}
                  <Show when={row().value !== undefined || row().toggle !== undefined}>
                    <span class="panel-control">
                      <Show when={row().cycle}>{(cycle) => <span class="panel-cycle-chevron" aria-hidden="true" onClick={(event) => { event.stopPropagation(); cycle()(-1) }}>‹</span>}</Show>
                      <Show when={row().value !== undefined}><span class="panel-value" aria-busy={row().valueBusy || undefined}>{row().value}</span></Show>
                      <Show when={row().cycle}>{(cycle) => <span class="panel-cycle-chevron" aria-hidden="true" onClick={(event) => { event.stopPropagation(); cycle()(1) }}>›</span>}</Show>
                      <Show when={row().toggle !== undefined}><span class="panel-toggle" classList={{ on: row().toggle === true }} /></Show>
                    </span>
                  </Show>
                </div>
              </>
            )}
          </Key>
          </div>
        </div>
        <Show when={footer()}>
          {(text) => (
            <div class="panel-footer" role="button" onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={() => { deps.client.openSheet("commands"); deps.close() }}>{text()}</div>
          )}
        </Show>
      </div>
    </Show>
  )

  return { view, onKeyDown, open }
}
