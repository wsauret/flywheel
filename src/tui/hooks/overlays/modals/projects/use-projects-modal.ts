import { batch, createMemo, createSignal, onCleanup } from "solid-js"
import { isAbsolute, join, resolve, sep } from "node:path"

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { collapseHome } from "../../../../../infra/platform/files/home-path.js"
import { unescapeShellPath } from "../../../../../orchestration/agent-runtime/tools/files/tool-paths.js"
import { deleteProjectQuestion, joinProjectsQuestion, projectRefusalText } from "../../../../../protocol/client/projects/project-data-copy.js"
import { distinguishingPath } from "../../../../../protocol/client/format.js"
import { createAccountProjectsReader, type AccountProjectsReader } from "../../../../../protocol/client/projects/account-projects-reader.js"
import type { AccountProjectRow } from "../../../../../protocol/rpc/account-projects.js"
import type { AccountProjectAnswer, AccountProjectRequest } from "../../../../../protocol/runtime/project-acts.js"
import type { ModalHandle } from "../../../../components/modal-stack.js"
import { createListModalKeys, type ListModalKeyEvent } from "../../../../components/modal/select/modal-list-keys.js"
import { matchAction } from "../../../../components/modal/select/modal-select-helpers.js"
import type { ProjectsFolderField, ProjectsQuestion } from "../../../../modals/projects/projects-modal-types.js"
import { PROJECTS_VIEW_KEYS } from "../../../../terminal/keymap/projects-view-keys.js"
import type { SessionListKey } from "../../../../terminal/keymap/session-list-keys.js"
import { createControlledTextEditor, SINGLE_LINE_TEXT_ENTRY_POLICY } from "../../../../terminal/keymap/text-entry.js"
import { createKeyedListSelection } from "../../../../components/modal/select/create-keyed-list-selection.js"
import type { ProjectsModalDeps, ProjectsModalHook } from "./use-projects-modal-types.js"

type Choice = ProjectsQuestion["choice"]

/** The act that the person is about to do on one project. */
type Step =
  | { readonly kind: "delete"; readonly project: string; readonly choice: Choice }
  | {
    readonly kind: "folder"
    readonly project: string
    readonly problem?: string
    readonly sending?: true
    /** The folder holds chats, and the person says whether they join. */
    readonly joins?: { readonly folder: string; readonly other: string; readonly chats: number; readonly choice: Choice }
  }

interface Action extends SessionListKey {
  readonly run: (row: AccountProjectRow) => void
}

/** The whole path that `text` names, or undefined for a path that starts at
 *  neither a root nor the home folder: a terminal of many projects has no
 *  folder that a person could mean by a relative path. */
function wholePath(text: string, home: string): string | undefined {
  const typed = text.trim()
  const inHome = typed.startsWith("~/") || (sep === "\\" && typed.startsWith("~\\"))
  if (typed === "~" || inHome) return resolve(join(home, typed.slice(1)))
  return isAbsolute(typed) ? resolve(typed) : undefined
}

/** A terminal pastes a folder that the person drops on it with its spaces
 *  escaped for a shell. */
function pastedPath(text: string): string {
  const path = text.trim()
  return sep === "/" && isAbsolute(path) ? unescapeShellPath(path) : text
}

/** Every project of this machine, with the acts on its data. The service reads
 *  the rows and their numbers only while the view is open, and nothing of them
 *  stays here afterwards (PI-INTERACTION-257). */
export function useProjectsModal(deps: ProjectsModalDeps): ProjectsModalHook {
  const { showToast } = deps
  const [reader, setReader] = createSignal<AccountProjectsReader>()
  const [revision, setRevision] = createSignal(0)
  const [filter, setFilter] = createSignal("")
  const [folderText, setFolderText] = createSignal("")
  const [begun, setBegun] = createSignal<Step>()
  /** The deletions that were sent. One that is done stays until its row leaves the list. */
  const [deletions, setDeletions] = createSignal<ReadonlyMap<string, "waits" | "done">>(new Map())
  const filterEditor = createControlledTextEditor({ value: filter, setValue: search, policy: SINGLE_LINE_TEXT_ENTRY_POLICY })
  const folderEditor = createControlledTextEditor({ value: folderText, setValue: typeFolder, policy: SINGLE_LINE_TEXT_ENTRY_POLICY })
  let entry: ModalHandle | undefined

  const shownPath = (path: string): string => collapseHome(path, deps.accountHome)
  const ready = createMemo(() => { revision(); return reader()?.ready() ?? false })
  const projects = createMemo<readonly AccountProjectRow[]>(() => {
    revision()
    if (!ready()) return []
    return (reader()?.rows() ?? []).toSorted((left, right) => (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0) || left.label.localeCompare(right.label) || left.id.localeCompare(right.id))
  })
  const byId = createMemo(() => new Map(projects().map((row) => [row.id, row])))
  const paths = createMemo(() => new Map(projects().map((row) => [row.id, distinguishingPath(row, projects())])))
  const rows = createMemo(() => {
    const words = filter().toLowerCase().split(/\s+/).filter(Boolean)
    if (words.length === 0) return projects()
    return projects().filter(({ label, root }) => {
      const text = [label, root, shownPath(root)].join("\n").toLowerCase()
      return words.every((word) => text.includes(word))
    })
  })
  const selection = createKeyedListSelection(() => rows().map((row) => row.id))
  const now = createMemo(() => Math.floor(deps.now() / 60_000) * 60_000)
  const deleting = createMemo<ReadonlySet<string>>(() => new Set(deletions().keys()))
  const isOpen = createMemo(() => deps.modal.stack.some((modal) => modal.element === deps.renderModal))

  /** The step and its project, while the list holds the project. */
  const step = createMemo(() => {
    const current = begun()
    const row = current && byId().get(current.project)
    return row && { ...current, row }
  })
  const pane = createMemo((): ProjectsQuestion | ProjectsFolderField | undefined => {
    const current = step()
    if (current === undefined) return undefined
    const { row } = current
    if (current.kind === "delete") return { kind: "question", ...deleteProjectQuestion(row), choice: current.choice }
    const { joins } = current
    if (joins) return { kind: "question", ...joinProjectsQuestion(row.label, joins.other, joins.chats), choice: joins.choice }
    return { kind: "folder", label: row.label, problem: current.problem, sending: current.sending ?? false }
  })

  function search(query: string): void {
    batch(() => { setFilter(query); selection.select(0) })
  }

  function typeFolder(text: string): void {
    batch(() => {
      setFolderText(text)
      setBegun((current) => current?.kind === "folder" ? { kind: "folder", project: current.project } : current)
    })
  }

  function openProjectsModal(): void {
    batch(() => {
      entry = deps.modal.replace(deps.renderModal, { onKey: handleKey, onPaste: handlePaste, onClose: closed })
      selection.reset()
      setReader(createAccountProjectsReader({ connect: deps.projects.connect, changed: publish }))
    })
  }

  function publish(): void {
    batch(() => {
      setRevision((count) => count + 1)
      if (!ready()) return
      setDeletions((held) => new Map([...held].filter(([id, state]) => state === "waits" || byId().has(id))))
    })
  }

  function closed(): void {
    reader()?.close()
    batch(() => {
      setReader(undefined)
      setBegun(undefined)
      setFilter("")
      setFolderText("")
      setDeletions((held) => new Map([...held].filter(([, state]) => state === "waits")))
    })
    for (const editor of [filterEditor, folderEditor]) editor.resetEphemeralState({ cursor: 0 })
  }
  onCleanup(() => reader()?.close())

  function close(): void {
    entry?.close()
  }

  function selectRow(index: number): void {
    batch(() => { setBegun(undefined); selection.select(index) })
  }

  /** The service's answer. A request that got none reads as refused, with the reason. */
  function ask(request: AccountProjectRequest): Promise<AccountProjectAnswer> {
    return deps.projects.request(request).catch((cause: unknown) => ({ kind: "refused", refusal: { kind: "failed", message: errorMessage(cause) } }))
  }

  function startChat({ id, label, state }: AccountProjectRow): void {
    // A holder on another system can have ended, which the project's own view asks about (PI-INTERACTION-259).
    if (state.kind === "held" && state.by !== "another-system") {
      showToast({ message: projectRefusalText({ kind: "held", by: state.by }, label), variant: "warning" })
      return
    }
    close()
    void deps.newChat(id).catch((error: unknown) => { showToast({ message: errorMessage(error), variant: "error" }) })
  }

  function beginFolder({ id }: AccountProjectRow): void {
    batch(() => { setFolderText(""); setBegun({ kind: "folder", project: id }) })
    folderEditor.resetEphemeralState({ cursor: 0 })
  }

  /** The deletion runs in the service, so the list stays usable and the view
   *  can close meanwhile. */
  async function deleteData({ id, label }: AccountProjectRow): Promise<void> {
    batch(() => { setBegun(undefined); setDeletions((held) => new Map(held).set(id, "waits")) })
    const outcome = await ask({ kind: "delete", project: id })
    const done = outcome.kind === "done"
    setDeletions((held) => {
      const next = new Map(held)
      if (done && byId().has(id)) next.set(id, "done")
      else next.delete(id)
      return next
    })
    if (done) showToast({ message: `Deleted all Flywheel data of ${label}.`, variant: "info" })
    else if (outcome.kind === "refused") showToast({ message: `Could not delete the data of ${label}. ${projectRefusalText(outcome.refusal, label)}`, variant: "warning" })
  }

  /** Sends the folder and shows the answer beside the field, or in a notice
   *  when the person left the field before it came. */
  async function place({ id, label }: AccountProjectRow, folder: string, joins: boolean): Promise<void> {
    const sent: Step = { kind: "folder", project: id, sending: true }
    setBegun(sent)
    const outcome = await ask({ kind: "place", project: id, folder, ...(joins ? { joins } : {}) })
    const shown = step() !== undefined && begun() === sent
    switch (outcome.kind) {
      case "done":
        if (shown) setBegun(undefined)
        showToast({ message: `${label} now has the folder ${shownPath(folder)}.`, variant: "success" })
        return
      case "holds-chats": {
        const { label: other, chats } = outcome
        if (shown) setBegun({ kind: "folder", project: id, joins: { folder, other, chats, choice: "cancel" } })
        else showToast({ message: `${label} keeps its folder, because ${shownPath(folder)} already has sessions of ${other}.`, variant: "warning" })
        return
      }
      case "refused": {
        const problem = projectRefusalText(outcome.refusal, label)
        if (shown) setBegun({ kind: "folder", project: id, problem })
        else showToast({ message: `Could not give ${label} another folder. ${problem}`, variant: "warning" })
      }
    }
  }

  function submitFolder(row: AccountProjectRow): void {
    const path = wholePath(folderText(), deps.accountHome)
    if (path === undefined) setBegun({ kind: "folder", project: row.id, problem: "Type the whole path of the folder, such as ~/code/app." })
    else void place(row, path, false)
  }

  const waits = (): boolean => {
    const shown = pane()
    return shown?.kind === "question" && shown.waits === true
  }

  function answer(confirmed: boolean): void {
    if (confirmed && waits()) return
    const current = step()
    if (current?.kind === "delete") {
      if (confirmed) void deleteData(current.row)
      else setBegun(undefined)
    } else if (current?.joins) {
      if (confirmed) void place(current.row, current.joins.folder, true)
      else setBegun({ kind: "folder", project: current.project })
    }
  }

  function choose(choice: Choice): void {
    if (waits()) return
    setBegun((current) => {
      if (current?.kind === "delete") return { ...current, choice }
      return current?.joins ? { ...current, joins: { ...current.joins, choice } } : current
    })
  }

  function handleQuestionKey(evt: ListModalKeyEvent, { choice }: ProjectsQuestion): void {
    evt.preventDefault?.()
    switch (evt.name.toLowerCase()) {
      case "escape": answer(false); return
      case "return":
      case "enter": answer(choice === "confirm"); return
      case "left":
      case "right":
      case "tab": choose(choice === "confirm" ? "cancel" : "confirm")
    }
  }

  function handleFolderKey(evt: ListModalKeyEvent, { sending }: ProjectsFolderField): void {
    if (sending && evt.name.toLowerCase() !== "escape") return
    const result = folderEditor.handleKey(evt)
    const row = step()?.row
    if (result === "cancel") setBegun(undefined)
    else if (result === "submit" && row) submitFolder(row)
  }

  const newChat: Action = { ...PROJECTS_VIEW_KEYS.newChat, run: startChat }
  const placeGone: Action = { ...PROJECTS_VIEW_KEYS.placeGone, run: beginFolder }
  const placeOther: Action = { ...PROJECTS_VIEW_KEYS.place, run: beginFolder }
  const remove: Action = { ...PROJECTS_VIEW_KEYS.delete, run: ({ id }) => { setBegun({ kind: "delete", project: id, choice: "cancel" }) } }
  const actions = createMemo((): readonly Action[] => {
    const row = rows()[selection.cursor()]
    if (row === undefined || deleting().has(row.id)) return []
    if (row.accountHome) return [newChat]
    return [row.folderGone ? placeGone : newChat, ...(row.data?.keepsFolder ? [] : [placeOther]), remove]
  })

  /** Runs what `key` does on the selected project, and answers whether it does something. */
  function act(key: string): boolean {
    const row = rows()[selection.cursor()]
    const action = matchAction(key, actions())
    if (row === undefined || action === undefined) return false
    if (selection.claim()) action.run(row)
    return true
  }

  const handleKey = createListModalKeys({
    rows, cursor: selection.cursor, setCursor: selection.select, selectable: () => true,
    onSelect: () => { act("enter") },
    onClose: close,
    extra: (evt) => {
      const shown = pane()
      if (shown?.kind === "question") { handleQuestionKey(evt, shown); return true }
      if (shown?.kind === "folder") { handleFolderKey(evt, shown); return true }
      // The acts go before the search field, which would take ctrl+d as its own.
      if (deps.addProject && evt.ctrl && !evt.meta && evt.name.toLowerCase() === "a") {
        evt.preventDefault?.()
        close()
        deps.addProject()
        return true
      }
      if (!evt.ctrl || evt.meta || !act(`ctrl+${evt.name.toLowerCase()}`)) return false
      evt.preventDefault?.()
      return true
    },
    textInput: (evt) => { filterEditor.handleKey(evt) },
  })

  function handlePaste(text: string): void {
    const shown = pane()
    if (shown === undefined) filterEditor.handlePaste(text)
    else if (shown.kind === "folder" && !shown.sending) folderEditor.handlePaste(pastedPath(text))
  }

  return {
    openProjectsModal, closeProjectsModal: close, isOpen, ready, rows, cursor: selection.cursor, navigationRevision: selection.revision,
    pathOf: (id) => paths().get(id), shownPath, deleting, actions, pane, now, canAdd: deps.addProject !== undefined,
    filterPresentation: filterEditor.presentation, folderPresentation: folderEditor.presentation, selectRow, answer,
  }
}