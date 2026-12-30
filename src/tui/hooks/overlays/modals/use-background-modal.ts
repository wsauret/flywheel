import { batch, createEffect, createMemo, createSignal, type Accessor, type JSX } from "solid-js"
import { createKeyedListSelection } from "../../../components/modal/select/create-keyed-list-selection.js"
import { firstReadWords, keepEqual } from "../../../../protocol/runtime/reading.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { RuntimeClient } from "../../../../protocol/runtime/app-service-types.js"
import type { BackgroundWorkRow, BackgroundWorkTarget } from "../../../../protocol/session/background-index-protocol-types.js"
import {
  backgroundIndexEntries,
  backgroundRowDetail,
  canStopBackgroundRow,
  servedBackgroundRow,
  stopBackgroundRow as dispatchStop,
  type BackgroundIndexEntry,
  type BackgroundIndexFilter,
  type BackgroundIndexState,
} from "../../../../protocol/client/work/background-index.js"
import { createListModalKeys } from "../../../components/modal/select/modal-list-keys.js"
import { flattenWithCategories } from "../../../components/modal/select/modal-select-helpers.js"
import type { ModalSelectOption, FilteredResult } from "../../../components/modal/select/modal-select-types.js"
import type { ModalContext } from "../../../components/modal-stack.js"
import type { ShellServices, ShellSignals } from "../../state/shell-state.js"
import { childCancelKeyAnswer } from "../../../modals/child-cancel-confirmation.js"

/** Lines of live output shown for each expanded process. */
const TAIL_LINES = 12
const NO_LINES: readonly string[] = []

interface BackgroundModalDeps {
  modal: ModalContext
  renderModal: () => JSX.Element
  signals: Pick<ShellSignals, "foregroundId" | "backgroundIndex" | "streamingToolText" | "roleView" | "ensureRoleViews">
  appService: Pick<RuntimeClient, "dispatch">
  showToast: ShellServices["showToast"]
  /** Lands the transcript on the card of a tool call, and loads older
   *  transcript when the card is not resident. */
  navigateToProcess: (toolUseId: string) => void
  openTarget: (target: BackgroundWorkTarget) => void | Promise<void>
}

/** The viewed session owns both its live output and transcript navigation. */
export interface BackgroundModalTarget {
  sessionId: string
  streamingToolText: ShellSignals["streamingToolText"]
  navigateToProcess: (toolUseId: string) => void
}

export interface BackgroundModalHook {
  backgroundModalResult: Accessor<FilteredResult<BackgroundIndexEntry>>
  backgroundModalCursor: Accessor<number>
  backgroundModalNavigationRevision: Accessor<number>
  backgroundModalHasWork: Accessor<boolean>
  backgroundModalFilter: Accessor<BackgroundIndexFilter>
  /** What the list says when it shows no row. */
  backgroundModalEmpty: Accessor<string>
  /** Undefined while collapsed; an empty tail means that no output came yet. An ended command keeps its last lines. */
  backgroundModalTail: (rowId: string) => readonly string[] | undefined
  /** Whether Space shows or hides the output of `row`. */
  backgroundModalTogglesOutput: (row: BackgroundWorkRow) => boolean
  /** Opens the target session's work, or the foreground chat when omitted. */
  openBackgroundModal: (target?: BackgroundModalTarget) => void
  /** A click: closes the list and lands on the row's card. */
  landBackgroundRow: (rowIndex: number) => void
  stopBackgroundRow: (rowIndex: number) => void
  setBackgroundFilter: (filter: BackgroundIndexFilter) => void
  /** The child whose Cancel the list asks about now, by name. */
  backgroundModalCancelQuestion: Accessor<CancelQuestion | undefined>
  /** The person's answer to that question. */
  answerBackgroundCancel: (confirmed: boolean) => void
}

/** A child-Cancel question that waits for the person's answer. */
interface CancelQuestion {
  readonly kind: "workflow" | "subagent"
  readonly name: string
  readonly answer: (confirmed: boolean) => void
}

function isRunningCommand(row: BackgroundWorkRow): boolean {
  return row.kind === "command" && row.status === "running"
}

export function useBackgroundModal(deps: BackgroundModalDeps): BackgroundModalHook {
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [target, setTarget] = createSignal<BackgroundModalTarget>()
  // A convenience for this terminal only, kept for the life of its process.
  const [filter, setFilter] = createSignal<BackgroundIndexFilter>("active")
  const index = deps.signals.backgroundIndex
  const [cancelQuestion, setCancelQuestion] = createSignal<CancelQuestion>()

  const indexState = createMemo<BackgroundIndexState | undefined>(() => {
    const sessionId = target()?.sessionId
    return sessionId === undefined ? undefined : index.state(sessionId)
  })
  const allRows = createMemo<readonly BackgroundWorkRow[]>(() => {
    const state = indexState()
    return state !== undefined && "rows" in state ? state.rows ?? [] : []
  })

  createEffect(() => {
    deps.signals.ensureRoleViews(allRows().flatMap((row) => row.roleSessionId === undefined ? [] : [row.roleSessionId]))
  })

  const result = createMemo<FilteredResult<BackgroundIndexEntry>>(() => {
    const options: ModalSelectOption<BackgroundIndexEntry>[] = backgroundIndexEntries(allRows(), filter()).map((entry) => {
      const row = servedBackgroundRow(entry.row, entry.row.roleSessionId === undefined ? undefined : deps.signals.roleView(entry.row.roleSessionId))
      return { id: row.id, title: row.title, rightDetail: backgroundRowDetail(row), value: { ...entry, row } }
    })
    return flattenWithCategories(options, false)
  })

  const empty = createMemo(() => {
    const state = indexState()
    if (state?.status === "error") return `Could not read background work: ${state.error}`
    if (allRows().length === 0) return state?.status === "loading" ? firstReadWords("Reading background work") : "No background work in this session"
    return filter() === "agents" ? "No active agents · a shows all" : "No active background work · a shows all"
  })

  const selection = createKeyedListSelection(() => result().rows.map((row) => row.kind === "option" ? row.option.id : undefined))

  function rowAt(rowIndex: number): BackgroundWorkRow | undefined {
    const row = result().rows[rowIndex]
    return row?.kind === "option" ? row.option.value.row : undefined
  }

  /** The lines that each expanded row shows. The runtime takes the live text away when the command ends, so the row
   *  keeps its last lines until the person collapses it. */
  const tails = createMemo<ReadonlyMap<string, readonly string[]>>((shown) => {
    const live = target()?.streamingToolText()
    return new Map([...expanded()].map((rowId) => {
      const content = live?.[rowId]?.content
      const last = shown.get(rowId)
      return [rowId, content ? keepEqual(last, content.replace(/\r?\n$/, "").split(/\r?\n/).slice(-TAIL_LINES)) : last ?? NO_LINES]
    }))
  }, new Map())

  /** Only a running command has live output to show; a finished one's card holds its settled output. */
  function togglesOutput(row: BackgroundWorkRow): boolean {
    return expanded().has(row.id) || isRunningCommand(row)
  }

  /** Asks inside the list, which stays mounted, whether to cancel the child
   *  `name` names. A new question or the list's close declines the one
   *  before it. */
  function askCancel(name: string, kind: CancelQuestion["kind"]): Promise<boolean> {
    cancelQuestion()?.answer(false)
    return new Promise((resolve) => {
      const question: CancelQuestion = {
        name, kind,
        answer: (confirmed) => {
          if (cancelQuestion() === question) setCancelQuestion(undefined)
          resolve(confirmed)
        },
      }
      setCancelQuestion(question)
    })
  }

  /** Stops a command at once, and cancels a child only after the person
   *  confirms it, because a canceled child is final. A refusal shows the
   *  runtime's reason. */
  function stopBackgroundRow(rowIndex: number): void {
    const row = rowAt(rowIndex)
    if (!row || !selection.claim(rowIndex) || !canStopBackgroundRow(row)) return
    const confirmed = row.kind === "command" ? Promise.resolve(true) : askCancel(row.title, row.kind)
    void confirmed
      .then((stop) => stop ? dispatchStop(deps.appService, row) : false)
      .catch((err: unknown) => { deps.showToast({ message: errorMessage(err), variant: "error" }) })
  }

  function landBackgroundRow(rowIndex: number): void {
    const row = rowAt(rowIndex)
    if (!row || !selection.claim(rowIndex)) return
    // Read before clear: closing the modal releases its target.
    const navigateToProcess = target()?.navigateToProcess
    deps.modal.clear()
    navigateToProcess?.(row.cardToolUseId)
  }

  /** Enter opens the producer's typed place, or lands on a command without one. */
  function openBackgroundRow(rowIndex: number): void {
    const row = rowAt(rowIndex)
    if (row?.target === undefined) {
      landBackgroundRow(rowIndex)
      return
    }
    if (!selection.claim(rowIndex)) return
    deps.modal.clear()
    void Promise.resolve(deps.openTarget(row.target)).catch((err: unknown) => deps.showToast({ message: errorMessage(err), variant: "error" }))
  }

  function setBackgroundFilter(next: BackgroundIndexFilter): void {
    batch(() => {
      setFilter(next)
      selection.reveal()
    })
  }

  const listKeys = createListModalKeys({
    rows: () => result().rows,
    cursor: selection.cursor,
    setCursor: selection.select,
    onSelect: openBackgroundRow,
    onClose: () => deps.modal.clear(),
    extra: (event) => {
      if (event.name === "x") {
        event.preventDefault?.()
        stopBackgroundRow(selection.cursor())
        return true
      }
      if (event.name === "a") {
        event.preventDefault?.()
        setBackgroundFilter(filter() === "all" ? "active" : "all")
        return true
      }
      if (event.name === "g") {
        event.preventDefault?.()
        setBackgroundFilter(filter() === "agents" ? "active" : "agents")
        return true
      }
      if (event.name !== "space") return false
      event.preventDefault?.()
      const row = rowAt(selection.cursor())
      if (selection.claim() && row && togglesOutput(row)) {
        setExpanded((current) => {
          const next = new Set(current)
          if (next.has(row.id)) next.delete(row.id)
          else next.add(row.id)
          return next
        })
      }
      return true
    },
  })
  // An open question takes every key, so a key meant for it never moves the list.
  const handleKey: typeof listKeys = (event) => {
    const question = cancelQuestion()
    if (question === undefined) return listKeys(event)
    event.preventDefault?.()
    const answer = childCancelKeyAnswer(event.name)
    if (answer !== undefined) question.answer(answer)
  }

  function openBackgroundModal(nextTarget?: BackgroundModalTarget): void {
    const foregroundId = deps.signals.foregroundId()
    const opened = nextTarget ?? (foregroundId === undefined ? undefined
      : { sessionId: foregroundId, streamingToolText: deps.signals.streamingToolText, navigateToProcess: deps.navigateToProcess })
    if (opened === undefined) return
    setExpanded(new Set<string>())
    // Replace first: it closes the previous entry, whose onClose releases
    // the target that this open sets. The foreground or the child viewer
    // that opens the list follows its index, so the list reads nothing.
    deps.modal.replace(deps.renderModal, { onKey: handleKey, onClose: () => { cancelQuestion()?.answer(false); setTarget(undefined) } })
    setTarget(opened)
    selection.reset()
  }

  return {
    backgroundModalResult: result,
    backgroundModalCursor: selection.cursor,
    backgroundModalNavigationRevision: selection.revision,
    backgroundModalHasWork: () => allRows().length > 0,
    backgroundModalFilter: filter,
    backgroundModalEmpty: empty,
    backgroundModalTail: (rowId) => tails().get(rowId),
    backgroundModalTogglesOutput: togglesOutput,
    openBackgroundModal,
    landBackgroundRow,
    stopBackgroundRow,
    setBackgroundFilter,
    backgroundModalCancelQuestion: cancelQuestion,
    answerBackgroundCancel: (confirmed) => cancelQuestion()?.answer(confirmed),
  }
}
