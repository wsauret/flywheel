import { collapseHome } from "../../../../infra/platform/files/home-path.js"
import type { RuntimeSessionDetailView } from "../../../../protocol/session/session-detail-protocol-types.js"
import type { Accessor, JSX } from "solid-js"
import { createMemo, createSignal } from "solid-js"
import type { FrontendActivity } from "../../../../protocol/runtime/app-service-types.js"
import type { ContextGaugeCopy } from "../../../../protocol/client/chat/context-compaction.js"
import { formatSpend, sessionStatusMark } from "../../../../protocol/client/format.js"
import { autoInstallCopy } from "../../../../protocol/client/runtime/copy/runtime-policy-copy.js"
import { describeUpdateStatus } from "../../../../protocol/client/runtime/copy/update-status-copy.js"
import type { BudgetView } from "../../../../protocol/session/budget-protocol-types.js"
import type { UpdateStatusView } from "../../../../protocol/runtime/update-protocol-types.js"
import type { ModuleRowAction } from "../../../../protocol/protocol-module.js"
import { createKeyedListSelection } from "../../../components/modal/select/create-keyed-list-selection.js"
import { asksRetry } from "../../../components/modal/reading-retry.js"
import type { FrameReading } from "../../../components/modal/reading-view.js"
import { createListModalKeys } from "../../../components/modal/select/modal-list-keys.js"
import type { ModalContext, ModalHandle } from "../../../components/modal-stack.js"
import { copyNotice, type Clipboard } from "../../../terminal/clipboard.js"
import type { ShellServices } from "../../state/shell-state.js"
import { statusRowKey, type StatusRow } from "../../../modals/status-modal-types.js"
import type { ModuleSlots } from "../create-module-slots.js"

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
  modal: Pick<ModalContext, "replace">
  renderModal: (rows: Accessor<readonly StatusRow[]>, reading: Accessor<FrameReading | undefined>) => JSX.Element
  /** The kernel's own rows. The rows of the modules follow them. */
  rows: () => readonly StatusRow[]
  followModules: ModuleSlots["followStatus"]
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
  /** A click: highlights the row, then runs its action or copies its value. */
  selectStatusRow: (rowIndex: number) => void
}

export function useStatusModal(deps: StatusModalDeps): StatusModalHook {
  const [entry, setEntry] = createSignal<ModalHandle>()
  const isOpen = createMemo(() => entry()?.isOpen() === true)
  // oxlint-disable-next-line solid/reactivity -- boundary: each module reading tracks this accessor in its own source.
  const modules = deps.followModules(isOpen)
  const rows = createMemo(() => isOpen() ? [...deps.rows(), ...modules.rows()] : [])
  const selection = createKeyedListSelection(() => rows().map(statusRowKey), { startsEmpty: true })
  // Serialize copies so rapid input cannot land an earlier row's payload
  // on the clipboard after a later one.
  let copyChain: Promise<void> = Promise.resolve()
  function closeStatusModal(): void { entry()?.close() }

  /** The clipboard write always completes; only its feedback is view-local, so
   *  a modal that closed before the copy settled reports nothing. */
  function copyRow(rowIndex: number): void {
    const row = rows()[rowIndex]
    if (!row || row.waits || !selection.claim(rowIndex)) return
    const owner = entry()
    copyChain = copyChain
      .then(() => deps.copy(row.copy ?? row.value))
      .then((outcome) => { if (owner?.isOpen()) deps.showToast(copyNotice(outcome, row.label)) })
  }

  /** A row with an action runs it in place of the copy; the modal closes
   *  first so what the action opens is not replaced by it. */
  function activateRow(rowIndex: number): void {
    const row = rows()[rowIndex]
    const action = row?.action
    if (!action) {
      copyRow(rowIndex)
      return
    }
    if (row.waits || !selection.claim(rowIndex)) return
    closeStatusModal()
    deps.activate(action)
  }

  // The modal opens with no highlight (cursor -1): return closes until an
  // arrow key highlights a row, after which return copies like "c" does, or
  // runs the row's action when it has one.
  const handleKey = createListModalKeys({
    rows,
    cursor: selection.cursor,
    setCursor: selection.select,
    selectable: () => true,
    onSelect: (index) => {
      if (index >= 0) activateRow(index)
      else closeStatusModal()
    },
    onClose: closeStatusModal,
    extra: (evt) => {
      const reading = modules.reading()
      if (reading && asksRetry(evt, reading.of)) { evt.preventDefault?.(); modules.retry(); return true }
      if (evt.name !== "c") return false
      evt.preventDefault?.()
      copyRow(selection.cursor())
      return true
    },
  })

  return {
    openStatusModal: () => {
      selection.reset()
      // oxlint-disable-next-line solid/reactivity -- boundary: the modal stack renders this callback inside its own tracked root.
      setEntry(deps.modal.replace(() => deps.renderModal(rows, modules.reading), { onKey: handleKey }))
    },
    closeStatusModal,
    statusCursor: selection.cursor,
    selectStatusRow: activateRow,
  }
}