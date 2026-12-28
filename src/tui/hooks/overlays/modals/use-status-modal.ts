import { collapseHome } from "../../../../infra/platform/files/home-path.js"
import type { RuntimeSessionDetailView } from "../../../../protocol/session/session-detail-protocol-types.js"
import type { Accessor, JSX } from "solid-js"
import { createComputed, createMemo, createSignal, on } from "solid-js"
import type { FrontendActivity } from "../../../../protocol/runtime/app-service-types.js"
import type { ContextGaugeCopy } from "../../../../protocol/client/chat/context-compaction.js"
import { formatSpend, sessionStatusMark } from "../../../../protocol/client/format.js"
import { autoInstallCopy } from "../../../../protocol/client/runtime/copy/runtime-policy-copy.js"
import { describeUpdateStatus } from "../../../../protocol/client/runtime/copy/update-status-copy.js"
import type { BudgetView } from "../../../../protocol/session/budget-protocol-types.js"
import type { UpdateStatusView } from "../../../../protocol/runtime/update-protocol-types.js"
import type { ModuleRowAction } from "../../../../protocol/protocol-module.js"
import { createListModalKeys } from "../../../components/modal/select/modal-list-keys.js"
import type { ModalContext, ModalHandle } from "../../../components/modal-stack.js"
import { copyNotice, type Clipboard } from "../../../terminal/clipboard.js"
import type { ShellServices } from "../../state/shell-state.js"
import type { StatusRow } from "../../../modals/status-modal-types.js"

export interface StatusRowsInput {
  sessionId?: string
  sessionSource?: RuntimeSessionDetailView["source"]
  working?: boolean
  activity?: FrontendActivity
  accountHome?: string
  modelLabel?: string
  budget?: BudgetView
  context?: ContextGaugeCopy | null
  activeSessionCount: number
  sessionCount: number
  appVersion: string
  /** Directory that owns this project's durable state (ARCH-DIRECTORIES-001, ARCH-DIRECTORIES-011). Project
   *  identity only: it never restricts where tools run. */
  projectRoot: string
  /** Execution directory of the selected session, null when no session is
   *  selected. Read from session metadata, so an inactive or historical session
   *  reports the directory it actually ran in. */
  executionCwd: string | null
  /** The runtime's published update view, undefined until the update
   *  projection hydrates. Unknown is reported as no row rather than as off. */
  update: UpdateStatusView | undefined
}

/** The Updates row. A build that does not update itself says so alone, since
 *  no policy applies to it. A release or a checkout's source that could not start on
 *  this machine is named first, in the words every client uses, because no
 *  notice names it (PI-UPDATES-008, PI-UPDATES-009). For every other state the row shows the policy alone; the
 *  composer border names a release to take or to restart into. */
function updatesSummary(update: UpdateStatusView): string {
  const policy = autoInstallCopy(update.autoInstall).summary
  if (update.status.kind === "no-repository") return describeUpdateStatus(update.status)
  return update.status.kind === "refused" || update.status.kind === "source-refused" ? `${describeUpdateStatus(update.status)} · ${policy}` : policy
}

/** Diagnostics for the foreground session: identity, model, context pressure,
 * spend, and the `events search` invocation for deeper debugging. */
export function statusRows(input: StatusRowsInput): readonly StatusRow[] {
  const rows: StatusRow[] = []
  rows.push({
    label: "Session",
    value: input.sessionId
      ? [input.sessionId, sessionStatusMark(input.sessionSource, input.working, input.activity)].filter(Boolean).join(" · ")
      : "none",
    copy: input.sessionId,
  })
  if (input.modelLabel) rows.push({ label: "Model", value: input.modelLabel })
  const budget = input.budget
  const updating = budget?.totalsUpdating ? " · totals updating" : ""
  rows.push({
    label: "Context",
    value: input.context?.status ?? (budget?.totalsLoading || budget?.contextPromptTokens ? "totals loading" : `no usage yet${updating}`),
  }, {
    label: "Spend",
    value: budget ? formatSpend(budget) + updating : "no usage yet",
  }, { label: "Sessions", value: `${input.activeSessionCount} open · ${input.sessionCount} total` })
  const pathRow = (label: string, path: string) => ({ label, value: input.accountHome ? collapseHome(path, input.accountHome) : path, copy: path })
  rows.push(pathRow("Project root", input.projectRoot))
  if (input.executionCwd && input.executionCwd !== input.projectRoot) rows.push(pathRow("Working directory", input.executionCwd))
  rows.push({ label: "Version", value: `Flywheel ${input.appVersion} · Bun ${Bun.version}` })
  if (input.update !== undefined) rows.push({ label: "Updates", value: updatesSummary(input.update) })
  if (input.sessionId) rows.push({ label: "Debug", value: `flywheel events search --session ${input.sessionId} --errors` })
  return rows
}

interface StatusModalDeps {
  readonly onOpen?: () => void
  modal: Pick<ModalContext, "replace">
  renderModal: (rows: Accessor<readonly StatusRow[]>) => JSX.Element
  rows: () => readonly StatusRow[]
  /** Clipboard writer (Clipboard.copy in production; injected for tests). */
  copy: Clipboard["copy"]
  /** Runs a row's action once the modal has closed. */
  activate: (action: ModuleRowAction) => void
  showToast: ShellServices["showToast"]
}

export interface StatusModalHook {
  openStatusModal: () => void
  closeStatusModal: () => void
  statusCursor: Accessor<number>
  /** Click handler: highlight a row and copy its payload to the clipboard. */
  selectStatusRow: (rowIndex: number) => void
}

export function useStatusModal(deps: StatusModalDeps): StatusModalHook {
  const [entry, setEntry] = createSignal<ModalHandle>()
  const [selected, setSelected] = createSignal<string>()
  const rowKey = (row: StatusRow) => row.id ?? row.label
  const rows = createMemo(() => entry()?.isOpen() ? deps.rows() : [])
  const cursor = createMemo(() => {
    const key = selected()
    return key === undefined ? -1 : rows().findIndex((row) => rowKey(row) === key)
  })
  function setCursor(index: number): void {
    const row = rows()[index]
    setSelected(row && rowKey(row))
  }
  // A removed pick must not return when a conditional row reappears.
  createComputed(on(rows, () => {
    if (cursor() < 0) setSelected(undefined)
  }))
  // Serialize copies so rapid input cannot land an earlier row's payload
  // on the clipboard after a later one.
  let copyChain: Promise<void> = Promise.resolve()
  function closeStatusModal(): void { entry()?.close() }

  /** The clipboard write always completes; only its feedback is view-local, so
   *  a modal that closed before the copy settled reports nothing. */
  function copyRow(rowIndex: number): void {
    const row = rows()[rowIndex]
    if (!row) return
    const owner = entry()
    copyChain = copyChain
      .then(() => deps.copy(row.copy ?? row.value))
      .then((outcome) => { if (owner?.isOpen()) deps.showToast(copyNotice(outcome, row.label)) })
  }

  /** A row with an action runs it in place of the copy; the modal closes
   *  first so what the action opens is not replaced by it. */
  function activateRow(rowIndex: number): void {
    const action = rows()[rowIndex]?.action
    if (!action) {
      copyRow(rowIndex)
      return
    }
    closeStatusModal()
    deps.activate(action)
  }

  function selectStatusRow(rowIndex: number): void {
    if (!rows()[rowIndex]) return
    setCursor(rowIndex)
    activateRow(rowIndex)
  }

  // The modal opens with no highlight (cursor -1): return closes until an
  // arrow key highlights a row, after which return copies like "c" does, or
  // runs the row's action when it has one.
  const handleKey = createListModalKeys({
    rows,
    cursor,
    setCursor,
    selectable: () => true,
    onSelect: (index) => {
      if (index >= 0) activateRow(index)
      else closeStatusModal()
    },
    onClose: closeStatusModal,
    extra: (evt) => {
      if (evt.name !== "c") return false
      evt.preventDefault?.()
      copyRow(cursor())
      return true
    },
  })

  return {
    openStatusModal: () => {
      deps.onOpen?.()
      setSelected(undefined)
      // oxlint-disable-next-line solid/reactivity -- boundary: the modal stack renders this callback inside its own tracked root.
      setEntry(deps.modal.replace(() => deps.renderModal(rows), { onKey: handleKey }))
    },
    closeStatusModal,
    statusCursor: cursor,
    selectStatusRow,
  }
}