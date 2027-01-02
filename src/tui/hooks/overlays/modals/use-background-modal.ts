import { batch, createEffect, createMemo, createSignal, mapArray, untrack, type Accessor, type JSX } from "solid-js"
import { createKeyedListSelection } from "../../../components/modal/select/create-keyed-list-selection.js"
import { firstReadFailure, firstReadWords, keepEqual } from "../../../../protocol/runtime/reading.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { RuntimeClient } from "../../../../protocol/runtime/app-service-types.js"
import type { BackgroundWorkRow, BackgroundWorkTarget } from "../../../../protocol/session/background-index-protocol-types.js"
import {
  agentsList,
  agentRowWords,
  aroundPullRequests,
  backgroundRows,
  commandRowWords,
  commandsList,
  stopBackgroundRow as dispatchStop,
  type BackgroundIndexState,
  type BackgroundTab,
  type AgentEntry,
  type WorkGroup,
} from "../../../../protocol/client/work/background-index.js"
import { markdownPreview } from "../../../../protocol/client/work/markdown-preview.js"
import { createListModalKeys } from "../../../components/modal/select/modal-list-keys.js"
import type { ModalContext } from "../../../components/modal-stack.js"
import type { SessionSurface } from "../../state/sessions/create-session-surface.js"
import type { ShellServices, ShellSignals } from "../../state/shell-state.js"
import type { BackgroundListRow, BackgroundTabView, CancelQuestion } from "../../../modals/background-list.js"
import { childCancelKeyAnswer } from "../../../modals/child-cancel-confirmation.js"
import type { ModuleSlots } from "../create-module-slots.js"

/** Lines of live output shown for each expanded process. */
const TAIL_LINES = 12
const NO_LINES: readonly string[] = []
/** How many commands the list draws before the person asks for the rest. */
const DRAWN_COMMANDS = 200
const PULL_REQUEST_PREVIEW = 3

/** What the list reads of the subagent that runs a command. */
interface CommandOutputSource {
  readonly streamingToolText: SessionSurface["streamingToolText"]
  readonly transcript: Pick<SessionSurface["transcript"], "visibleRange">
}

interface BackgroundModalDeps {
  moduleAgentRows?: ModuleSlots["agentRows"]
  modal: ModalContext
  renderModal: () => JSX.Element
  signals: Pick<ShellSignals, "foregroundId" | "pendingQuestion" | "backgroundIndex" | "streamingToolText" | "roleView" | "ensureRoleViews">
  appService: Pick<RuntimeClient, "dispatch">
  showToast: ShellServices["showToast"]
  /** Lands the transcript on the card of a tool call, and loads older
   *  transcript when the card is not resident. */
  navigateToProcess: (toolUseId: string) => void
  openLink: (url: string) => void
  revealQuestion: () => void
  openTarget: (target: BackgroundWorkTarget) => void | Promise<void>
  /** Follows a session for as long as the calling owner lives. */
  createSessionSurface: (sessionId: Accessor<string | undefined>) => CommandOutputSource
}

/** The viewed session owns both its live output and transcript navigation. */
export interface BackgroundModalTarget {
  sessionId: string
  streamingToolText: ShellSignals["streamingToolText"]
  navigateToProcess: (toolUseId: string) => void
}

export interface BackgroundModalHook {
  backgroundModalTab: Accessor<BackgroundTab>
  backgroundModalView: (tab: BackgroundTab) => BackgroundTabView
  /** Undefined while collapsed; an empty tail means that no output came yet. An ended command keeps its last lines. */
  backgroundModalTail: (rowId: string) => readonly string[] | undefined
  /** Whether Space shows or hides the output of `row`. */
  backgroundModalTogglesOutput: (row: BackgroundWorkRow) => boolean
  /** Opens the list of `target`, or of the foreground chat, on `tab`, or on the tab that the person used last. */
  openBackgroundModal: (options?: { readonly target?: BackgroundModalTarget; readonly tab?: BackgroundTab }) => void
  /** A click on a row of the shown tab, which does what Enter does. */
  pressBackgroundRow: (rowIndex: number) => void
  stopBackgroundRow: (rowIndex: number) => void
  setBackgroundTab: (tab: BackgroundTab) => void
  /** The child whose Cancel the list asks about now, by name. */
  backgroundModalCancelQuestion: Accessor<CancelQuestion | undefined>
  /** The person's answer to that question. */
  answerBackgroundCancel: (confirmed: boolean) => void
}

function isRunningCommand(row: BackgroundWorkRow): boolean {
  return row.kind === "command" && row.status === "running"
}

const selectable = (row: BackgroundListRow): boolean => row.kind !== "heading"
const keysOf = (rows: readonly BackgroundListRow[]) => rows.map((row) => selectable(row) ? row.id : undefined)

/** Groups of a tab as rows: each heading, the rows under it, and the control of a long group. */
const groupedRows = <Entry>(groups: readonly WorkGroup<Entry>[], rowOf: (entry: Entry) => BackgroundListRow): readonly BackgroundListRow[] => groups.flatMap((group) => [
  { kind: "heading", id: `heading:${group.kind}`, label: group.label, count: group.count },
  ...group.entries.map(rowOf),
  ...(group.more === undefined ? [] : [{ kind: "more" as const, id: "more", label: group.more.label }]),
])

export function useBackgroundModal(deps: BackgroundModalDeps): BackgroundModalHook {
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [target, setTarget] = createSignal<BackgroundModalTarget>()
  // A convenience for this terminal only, kept for the life of its process.
  const [tab, setTab] = createSignal<BackgroundTab>("agents")
  const [allFinished, setAllFinished] = createSignal(false)
  const [linkChoice, setLinkChoice] = createSignal({ all: false })
  const [allCommands, setAllCommands] = createSignal(false)
  const index = deps.signals.backgroundIndex
  const [cancelQuestion, setCancelQuestion] = createSignal<CancelQuestion>()

  const indexState = createMemo<BackgroundIndexState | undefined>(() => {
    const sessionId = target()?.sessionId
    return sessionId === undefined ? undefined : index.state(sessionId)
  })
  const allRows = createMemo(() => backgroundRows(indexState()))

  createEffect(() => {
    deps.signals.ensureRoleViews(allRows().flatMap((row) => row.roleSessionId === undefined ? [] : [row.roleSessionId]))
  })

  const agents = createMemo(() => agentsList(allRows(), allFinished()))
  const agentRow = (entry: AgentEntry): BackgroundListRow => {
    const { roleSessionId } = entry.row
    const words = agentRowWords(entry.row, roleSessionId === undefined ? undefined : deps.signals.roleView(roleSessionId))
    return { kind: "agent", id: entry.row.id, entry, words }
  }
  const agentGroups = createMemo(() => {
    const { above, below } = aroundPullRequests(agents().groups)
    return { above: groupedRows(above, agentRow), below: groupedRows(below, agentRow) }
  })
  const questionRows = createMemo((): BackgroundListRow[] => {
    const sessionId = target()?.sessionId
    if (sessionId === undefined || sessionId !== deps.signals.foregroundId()) return []
    const question = deps.signals.pendingQuestion()
    if (!question) return []
    return [
      { kind: "heading", id: "heading:question", label: "Needs you" },
      {
        kind: "action", id: `question:${question.toolUseId}`, label: markdownPreview(question.questions[0]?.question ?? "") || "Open question",
        hint: "open question", press: () => { deps.modal.clear(); deps.revealQuestion() },
      },
    ]
  })
  const agentSelection = createKeyedListSelection()
  const pullRequests = createMemo(() => indexState()?.pullRequests)
  const linksFailed = createMemo(() => indexState()?.pullRequestsFailed)
  // Read the previous highlight before publishing the new keys. Once displaced,
  // the link stays in view until the person folds the list or opens it again.
  const linkPreview = createMemo<{ choice: { all: boolean }; all: boolean }>((previous) => {
    const links = pullRequests()
    const choice = linkChoice()
    if (previous?.choice !== choice) return { choice, all: choice.all }
    if (previous.all || !links || links.length <= PULL_REQUEST_PREVIEW) return previous
    const key = untrack(agentSelection.key)
    return links.findIndex((link) => link.url === key) >= PULL_REQUEST_PREVIEW ? { choice, all: true } : previous
  })
  const linkRows = createMemo((): BackgroundListRow[] => {
    const sessionId = target()?.sessionId
    const links = pullRequests() ?? []
    if (sessionId === undefined || (!links.length && !linksFailed())) return []
    const rows: BackgroundListRow[] = [{ kind: "heading", id: "heading:links", label: "Pull requests" }]
    const { all } = linkPreview()
    for (const link of all ? links : links.slice(0, PULL_REQUEST_PREVIEW)) {
      rows.push({
        kind: "action", id: link.url, label: link.label, detail: "↗",
        hint: "open in browser", press: () => deps.openLink(link.url),
      })
    }
    if (links.length > PULL_REQUEST_PREVIEW) {
      const label = all ? "Show fewer" : `Show all ${links.length}`
      rows.push({ kind: "action", id: "more:links", label, hint: label.toLowerCase(), press: () => setLinkChoice({ all: !all }) })
    }
    if (linksFailed()) {
      rows.push({ kind: "action", id: "retry:links", label: "Could not read pull requests. Retry", hint: "retry", press: () => index.refresh(sessionId) })
    }
    return rows
  })
  const moduleRows = createMemo(() => {
    const id = target()?.sessionId
    return id === undefined ? [] : deps.moduleAgentRows?.(id) ?? []
  })
  const agentRows = createMemo(() => {
    const { above, below } = agentGroups()
    const rows = [...questionRows(), ...moduleRows(), ...above, ...linkRows(), ...below]
    untrack(() => agentSelection.reconcile(keysOf(rows)))
    return rows
  })
  const commandSelection = createKeyedListSelection()
  const commands = createMemo(() => {
    const open = expanded()
    // The highlighted command stays drawn when it ends or newer ones push it past the limit.
    const highlighted = untrack(commandSelection.key)
    return commandsList(allRows(), { limit: DRAWN_COMMANDS, showAll: allCommands(), keeps: (rowId) => open.has(rowId) || rowId === highlighted })
  })
  const commandRows = createMemo(() => {
    const rows = groupedRows(commands().groups, (row) => ({ kind: "command", id: row.id, row, ...commandRowWords(row) }))
    untrack(() => commandSelection.reconcile(keysOf(rows)))
    return rows
  })

  const selections = { agents: agentSelection, commands: commandSelection }
  const rowsOf = (of: BackgroundTab) => of === "agents" ? agentRows() : commandRows()
  const selection = () => selections[tab()]

  function emptyWords(what: BackgroundTab): string {
    const state = indexState()
    if (state?.status === "error") return `Could not read the ${what}: ${state.error}`
    return state?.status === "loading" ? firstReadWords(`Reading ${what}`) : `No ${what} in this session`
  }

  const itemAt = (rowIndex: number): BackgroundListRow | undefined => rowsOf(tab())[rowIndex]
  function rowAt(rowIndex: number): BackgroundWorkRow | undefined {
    const item = itemAt(rowIndex)
    return item?.kind === "agent" ? item.entry.row : item?.kind === "command" ? item.row : undefined
  }

  /** The expanded commands that subagents run, by id. */
  const nested = createMemo<ReadonlyMap<string, { readonly subagent: string; readonly running: boolean }>>(() => {
    if (expanded().size === 0) return new Map()
    return new Map(commandRows().flatMap((item) => item.kind !== "command" || item.subagent === undefined || !expanded().has(item.id) ? []
      : [[item.id, { subagent: item.subagent, running: isRunningCommand(item.row) }] as const]))
  })
  // A session streams its output only to a client that follows it, and one follow serves all of its commands.
  const followed = () => [...new Set([...nested().values()].flatMap(({ subagent, running }) => running ? [subagent] : []))]
  const follows = createMemo(mapArray(followed, (subagent) => [subagent, deps.createSessionSurface(() => subagent)] as const))
  const sources = createMemo<ReadonlyMap<string, CommandOutputSource>>(() => new Map(follows()))

  /** The lines that each expanded row shows. The runtime takes the live text away when the command ends, so the row
   *  keeps its last lines until the person collapses it. */
  const tails = createMemo<ReadonlyMap<string, readonly string[]>>((shown) => {
    return new Map([...expanded()].map((rowId) => {
      const command = nested().get(rowId)
      const content = (command === undefined ? target() : sources().get(command.subagent))?.streamingToolText()[rowId]?.content
      const last = shown.get(rowId)
      return [rowId, content ? keepEqual(last, content.replace(/\r?\n$/, "").split(/\r?\n/).slice(-TAIL_LINES)) : last ?? NO_LINES]
    }))
  }, new Map())

  function tailOf(rowId: string): readonly string[] | undefined {
    const lines = tails().get(rowId)
    if (lines === undefined || lines.length > 0) return lines
    const command = nested().get(rowId)
    const status = command && sources().get(command.subagent)?.transcript.visibleRange()?.status
    switch (status?.kind) {
      case "loading": return [firstReadWords("Reading output")]
      case "recovery-failed": return [firstReadFailure("the output", status.message)]
      case "unavailable": return [firstReadFailure("the output", status.diagnostic)]
      default: return lines
    }
  }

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
    if (!row || !selection().claim(rowIndex) || row.stop === undefined) return
    const confirmed = row.kind === "command" ? Promise.resolve(true) : askCancel(row.title, row.kind)
    void confirmed
      .then((stop) => stop ? dispatchStop(deps.appService, row) : false)
      .catch((err: unknown) => { deps.showToast({ message: errorMessage(err), variant: "error" }) })
  }

  /** Closes the list and lands on the row's card. */
  function showInConversation(rowIndex: number): void {
    const row = rowAt(rowIndex)
    if (!row || !selection().claim(rowIndex)) return
    // Read before clear: closing the modal releases its target.
    const navigateToProcess = target()?.navigateToProcess
    deps.modal.clear()
    navigateToProcess?.(row.cardToolUseId)
  }

  /** Enter and a click: an agent opens, a command shows its card, and the control of a long group shows the rest. */
  function pressBackgroundRow(rowIndex: number): void {
    const item = itemAt(rowIndex)
    if (item?.kind === "action") {
      if (selection().claim(rowIndex)) item.press()
      return
    }
    if (item?.kind === "more") {
      if (selection().claim(rowIndex)) (tab() === "agents" ? setAllFinished : setAllCommands)((shown) => !shown)
      return
    }
    const row = rowAt(rowIndex)
    if (row === undefined) return
    if (row.kind === "command" || row.target === undefined) {
      showInConversation(rowIndex)
      return
    }
    if (!selection().claim(rowIndex)) return
    deps.modal.clear()
    void Promise.resolve(deps.openTarget(row.target)).catch((err: unknown) => deps.showToast({ message: errorMessage(err), variant: "error" }))
  }

  function setBackgroundTab(next: BackgroundTab): void {
    batch(() => {
      setTab(next)
      selections[next].reveal()
    })
  }

  const listKeys = createListModalKeys<BackgroundListRow>({
    rows: () => rowsOf(tab()),
    cursor: () => selection().cursor(),
    setCursor: (rowIndex) => selection().select(rowIndex),
    selectable,
    onSelect: pressBackgroundRow,
    onClose: () => deps.modal.clear(),
    extra: (event) => {
      if (event.name === "x") {
        event.preventDefault?.()
        stopBackgroundRow(selection().cursor())
        return true
      }
      if (event.name === "c") {
        event.preventDefault?.()
        showInConversation(selection().cursor())
        return true
      }
      if (event.name === "tab") {
        event.preventDefault?.()
        setBackgroundTab(tab() === "agents" ? "commands" : "agents")
        return true
      }
      if (event.name !== "space") return false
      event.preventDefault?.()
      const row = rowAt(selection().cursor())
      if (selection().claim() && row && togglesOutput(row)) {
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

  const openBackgroundModal: BackgroundModalHook["openBackgroundModal"] = (options = {}) => {
    const foregroundId = deps.signals.foregroundId()
    const opened = options.target ?? (foregroundId === undefined ? undefined
      : { sessionId: foregroundId, streamingToolText: deps.signals.streamingToolText, navigateToProcess: deps.navigateToProcess })
    if (opened === undefined) return
    setExpanded(new Set<string>())
    setAllFinished(false)
    setLinkChoice({ all: false })
    setAllCommands(false)
    // Replace first: it closes the previous entry, whose onClose releases
    // the target that this open sets. The foreground or the child viewer
    // that opens the list follows its index, so the list reads nothing.
    deps.modal.replace(deps.renderModal, { onKey: handleKey, onClose: () => { cancelQuestion()?.answer(false); setTarget(undefined) } })
    setTarget(opened)
    if (options.tab !== undefined) setTab(options.tab)
    for (const each of Object.values(selections)) each.reset()
  }

  return {
    backgroundModalTab: tab,
    backgroundModalView: (of) => ({
      get rows() { return rowsOf(of) },
      get cursor() { return selections[of].cursor() },
      get revision() { return selections[of].revision() },
      get count() { return (of === "agents" ? agents() : commands()).count },
      get empty() { return emptyWords(of) },
    }),
    backgroundModalTail: tailOf,
    backgroundModalTogglesOutput: togglesOutput,
    openBackgroundModal,
    pressBackgroundRow,
    stopBackgroundRow,
    setBackgroundTab,
    backgroundModalCancelQuestion: cancelQuestion,
    answerBackgroundCancel: (confirmed) => cancelQuestion()?.answer(confirmed),
  }
}
