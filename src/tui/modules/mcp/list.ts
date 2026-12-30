import { createSignal, onCleanup } from "solid-js"
import type { ScrollBoxRenderable } from "@opentui/core"
import { mcpClientAction, mcpDescriptionLabel, mcpDescriptionProblem, mcpDomain, mcpEnabledAction, mcpProjectEnabledAction, mcpRemovable, mcpRepairAction, type McpStatusRow } from "../../../protocol/modules/mcp.js"
import { projectNameOf } from "../../../protocol/client/format.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import type { ListModalKeyEvent } from "../../components/modal/select/modal-list-keys.js"
import type { TuiControllerHost, TuiSurfaceHost } from "../../tui-module.js"
import { createControlledTextEditor, SINGLE_LINE_TEXT_ENTRY_POLICY } from "../../terminal/keymap/text-entry.js"
import { createKeyedListSelection } from "../../components/modal/select/create-keyed-list-selection.js"

export interface McpRemovalState {
  readonly row: McpStatusRow
  readonly focus: number
}

/** The description of one server while the person edits it. */
interface McpDescriptionEdit {
  readonly row: McpStatusRow
  readonly value: string
}

type McpRequest = Extract<Parameters<TuiSurfaceHost["client"]["dispatch"]>[0], { type: "mcp.authenticate" | "mcp.reconnect" | "mcp.setEnabled" | "mcp.setClient" | "mcp.setDescription" | "mcp.setClaudeAiConnectors" | "mcp.remove" }>

/** The cached surface owns unsettled operations across modal openings. */
export function createMcpOperations(host: Pick<TuiSurfaceHost, "client" | "showToast">) {
  const [pending, setPending] = createSignal<string>()
  const run = (operation: string, request: McpRequest, done: string, active: () => boolean) => {
    if (!active() || pending()) return
    setPending(operation)
    void host.client.dispatch(request).then((result) => {
      if (!active()) return
      if (!result.ok) host.showToast({ message: result.error, variant: "error" })
      else if ("warning" in result && result.warning) host.showToast({ message: result.warning, variant: "warning" })
      else host.showToast({ message: done, variant: "success" })
    }).catch(() => {
      if (active()) host.showToast({ message: "MCP action failed. Check server settings and try again.", variant: "error" })
    }).finally(() => { setPending(undefined) })
  }
  return { pending, run }
}

/** Each opening owns its cursor, review and description edit; protocol rows remain the authority. */
export function createMcpList(host: Pick<TuiSurfaceHost, "read" | "client" | "showToast" | "close"> & Pick<TuiControllerHost, "projectRoot">, operations = createMcpOperations(host)) {
  const [review, setReview] = createSignal<McpRemovalState>()
  const rowsScroll = createModalScrollController()
  const reviewScroll = createModalScrollController()
  const attachReview = (viewport: ScrollBoxRenderable) => {
    reviewScroll.attach(viewport)
    onCleanup(reviewScroll.detach)
  }
  const [editing, setEditing] = createSignal<McpDescriptionEdit>()
  const editor = createControlledTextEditor({
    value: () => editing()?.value ?? "",
    setValue: (value) => setEditing((state) => state && { ...state, value }),
    policy: SINGLE_LINE_TEXT_ENTRY_POLICY,
  })
  /** A question or an edit is open, which holds the list still. */
  const held = () => review() !== undefined || editing() !== undefined
  const { pending } = operations
  const view = () => host.read(mcpDomain)
  const rows = () => view()?.servers
  const claudeAiConnectors = () => view()?.claudeAiConnectors
  const selection = createKeyedListSelection(() => rows()?.map((row) => row.name) ?? [])
  const cursor = selection.cursor
  const selected = () => rows()?.[cursor()]
  let active = true
  onCleanup(() => { active = false })
  const select = (index: number) => { if (!pending() && !held()) selection.select(Math.max(0, index)) }
  /** The row that an action key or a press acts on, or none while the list takes no action or only confirms the highlight. */
  const acted = (index = cursor()): McpStatusRow | undefined => {
    if (!active || pending() || held()) return undefined
    const row = rows()?.[index]
    return row !== undefined && selection.claim(index) ? row : undefined
  }
  /** Runs the one action that repairs the row's connection, when its status has one. */
  const repair = (index?: number) => {
    const row = acted(index)
    if (!row) return
    const action = mcpRepairAction(row)
    if (action?.kind === "authenticate") operations.run(`Authenticating ${row.name}...`, { type: "mcp.authenticate", server: row.name }, `${row.name} authenticated`, () => active)
    else if (action?.kind === "reconnect") operations.run(`Reconnecting ${row.name}...`, { type: "mcp.reconnect", server: row.name }, `${row.name} connected`, () => active)
  }
  const project = () => projectNameOf(host.projectRoot())
  const setEnabled = (projectOnly = false) => {
    const row = acted()
    if (!row) return
    const action = projectOnly ? mcpProjectEnabledAction(row, project()) : mcpEnabledAction(row, project())
    if (action) operations.run(`Turning ${action.enabled ? "on" : "off"} ${row.name}...`, { type: "mcp.setEnabled", server: row.name, scope: action.scope, enabled: action.enabled, expected: row.expected }, `${row.name} ${action.enabled ? "on" : "off"}`, () => active)
  }
  const setClient = () => {
    const row = acted()
    if (!row) return
    const action = mcpClientAction(row)
    if (action) operations.run(`Switching ${row.name}...`, { type: "mcp.setClient", server: row.name, scope: row.definitionScope, client: action.client, expected: row.expected }, `${row.name} uses ${action.client === "claude" ? "Claude" : "Flywheel"} as client`, () => active)
  }
  const describe = () => {
    const row = acted()
    if (!row || mcpDescriptionLabel(row) === undefined) return
    setEditing({ row, value: row.description ?? "" })
    editor.resetEphemeralState()
  }
  const description = () => {
    const state = editing()
    return state && { name: state.row.name, presentation: editor.presentation(), problem: mcpDescriptionProblem(state.value) }
  }
  const cancelDescription = () => { setEditing(undefined) }
  const saveDescription = () => {
    const state = editing()
    if (!state || mcpDescriptionProblem(state.value) !== undefined) return
    setEditing(undefined)
    const value = state.value.trim()
    if (value === (state.row.description ?? "")) return
    operations.run(`Saving the description of ${state.row.name}...`, { type: "mcp.setDescription", server: state.row.name, description: value, expected: state.row.expected }, `${state.row.name} ${value === "" ? "uses its own description" : "described"}`, () => active)
  }
  const paste = (text: string) => { if (editing()) editor.handlePaste(text) }
  const toggleClaudeAiConnectors = () => {
    const on = claudeAiConnectors()
    if (on === undefined || held()) return
    operations.run(`Turning ${on ? "off" : "on"} claude.ai connectors...`, { type: "mcp.setClaudeAiConnectors", enabled: !on }, `claude.ai connectors ${on ? "off" : "on"}`, () => active)
  }
  const remove = () => { const row = acted(); if (row && mcpRemovable(row)) setReview({ row, focus: 0 }) }
  const cancel = () => { if (!pending()) setReview(undefined) }
  const confirm = () => {
    const state = review()
    if (!state || pending()) return
    setReview(undefined)
    operations.run(`Removing ${state.row.name}...`, { type: "mcp.remove", server: state.row.name, scope: state.row.definitionScope, expected: state.row.expected }, `${state.row.name} removed`, () => active)
  }
  const close = () => { host.close() }
  const key = (event: ListModalKeyEvent): boolean => {
    const name = event.name.toLowerCase()
    if (pending()) {
      if (name === "escape" || name === "q") close()
      event.preventDefault?.()
      return true
    }
    if (editing()) {
      const outcome = editor.handleKey(event)
      if (outcome === "submit") saveDescription()
      else if (outcome === "cancel") cancelDescription()
      event.preventDefault?.()
      return true
    }
    const state = review()
    if (state) {
      event.preventDefault?.()
      if (name === "escape" || name === "q") cancel()
      else if (name === "up" || name === "k") reviewScroll.scrollBy(-1)
      else if (name === "down" || name === "j") reviewScroll.scrollBy(1)
      else if (name === "left" || name === "right" || name === "tab") setReview({ ...state, focus: state.focus === 0 ? 1 : 0 })
      else if (name === "return" || name === "enter") { if (state.focus === 0) cancel(); else confirm() }
      return true
    }
    if (name === "up" || name === "k" || name === "down" || name === "j") {
      const count = rows()?.length ?? 0
      if (count) select((cursor() + (name === "up" || name === "k" ? count - 1 : 1)) % count)
    } else if (name === "pageup" || name === "pagedown") {
      rowsScroll.pageBy(name === "pageup" ? -1 : 1)
    } else if (name === "enter" || name === "return") repair()
    else if (name === "r") { const row = selected(); if (row && mcpRepairAction(row)?.kind === "reconnect") repair() }
    else if (name === "e") setEnabled()
    else if (name === "p") setEnabled(true)
    else if (name === "c") setClient()
    else if (name === "t") describe()
    else if (name === "d") remove()
    else if (name === "u") toggleClaudeAiConnectors()
    else if (name === "escape" || name === "q") close()
    else return false
    event.preventDefault?.()
    return true
  }
  return { rows, project, claudeAiConnectors, cursor, selected, select, navigationRevision: selection.revision, pending, review, attachReview, rowsScroll, repair, setEnabled, setClient, describe, description, cancelDescription, saveDescription, paste, toggleClaudeAiConnectors, remove, cancel, confirm, close, key }
}

export type McpList = ReturnType<typeof createMcpList>
