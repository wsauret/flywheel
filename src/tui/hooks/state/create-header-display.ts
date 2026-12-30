import { batch, createMemo, createSignal, type Accessor } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { contextGaugeCopy, type ContextGaugeCopy } from "../../../protocol/client/chat/context-compaction.js"
import { projectNameOf } from "../../../protocol/client/format.js"
import { changeHeaderChoice, DEFAULT_HEADER_TABS, type HeaderChange } from "../../../protocol/client/session/header/header-choice.js"
import { composeHeader, contextContentsCommand, type HeaderRow } from "../../../protocol/client/session/header/header-composition.js"
import { headerStatistics, totalValueCopy, type TotalValueCopy } from "../../../protocol/client/session/header/session-readings.js"
import { sessionHeaderTime } from "../../../protocol/client/work/session-time.js"
import type { HeaderStatistics } from "../../../protocol/protocol-module.js"
import type { RuntimeModulesView } from "../../../protocol/runtime/module-protocol-types.js"
import { layoutHeader, READING_DOT, READING_PADDING, type HeaderLayout } from "../../components/chrome/header-layout.js"
import { readingColumns } from "../../components/chrome/reading-text.js"
import type { SettingsStore } from "./create-settings-store.js"
import { createDomainReader } from "./domains/create-module-domain-intakes.js"
import { isEmptyNewChat } from "./session-empty-state.js"
import type { SessionSurface } from "./sessions/create-session-surface.js"
import type { ShellServices, ShellSignals } from "./shell-state.js"

/** One edit of the header by the person. `tabs` sets how many whole tabs always show. */
type HeaderEdit = HeaderChange | { readonly kind: "tabs"; readonly count: number }

type HeaderSession = Pick<SessionSurface, "budget" | "summary" | "elapsed">

type HeaderSignals = Pick<ShellSignals,
  | "branch" | "branchUpdating" | "budgetView" | "elapsed" | "foregroundId" | "foregroundSummary" | "modules" | "outputView"
  | "projectRoot" | "runtimeHealth" | "sessionRow" | "sessionState"
> & {
  readonly display: Pick<ShellSignals["display"], "compactionThreshold">
  readonly moduleSelection: Accessor<Pick<RuntimeModulesView, "moduleIds"> | undefined>
}

interface HeaderDisplayDeps {
  readonly signals: HeaderSignals
  readonly settings: Pick<SettingsStore, "header" | "changeHeader" | "updateHeaderTabs">
  /** The columns that the tabs and the readings share. */
  readonly columns: Accessor<number>
  readonly openTabs: Accessor<number>
  readonly showToast: ShellServices["showToast"]
}

export interface HeaderDisplay {
  /** What the person chose, in order, also a reading that does not show. */
  readonly chosen: Accessor<readonly HeaderRow[]>
  /** The readings that the person can add. */
  readonly others: Accessor<readonly HeaderRow[]>
  /** The chosen readings on screen: those with text, up to the first that does not fit. */
  readonly drawn: Accessor<readonly HeaderRow[]>
  readonly layout: Accessor<HeaderLayout>
  /** How many whole tabs always show. */
  readonly keptTabs: Accessor<number>
  /** The explanation behind the context reading, or null while it is unknown. */
  readonly contextCopy: Accessor<ContextGaugeCopy | null>
  /** The context reading of the chat in front, in tokens. 0 while it is unknown. */
  readonly contextTokens: Accessor<number>
  /** The command that shows what the chat sends, or undefined while no enabled module has one. */
  readonly contextContents: Accessor<string | undefined>
  /** The amounts behind the total value reading, or null while it has none to show. */
  readonly totalValueCopy: Accessor<TotalValueCopy | null>
  /** The edit that puts `id` at `index` among the readings `others`. */
  readonly move: (id: string, others: readonly string[], index: number) => HeaderChange
  /** Shows a change that a drag has not finished, or undefined to drop it. */
  readonly preview: (change: HeaderChange | undefined) => void
  /** Saves an edit and shows it at once. A refused edit returns to the saved value with a notice. */
  readonly save: (edit: HeaderEdit) => Promise<void>
  readonly saving: Accessor<boolean>
  /** True while the header editor is open: then a chosen reading with nothing
   *  to say shows its placeholder, and a press on a reading runs no action
   *  (PI-INTERACTION-232). */
  readonly editing: Accessor<boolean>
  readonly setEditing: (editing: boolean) => void
  /** The chosen readings of another session, for the viewer that shows it. */
  readonly readingsOf: (session: Pick<SessionSurface, "sessionId" | "budget" | "summary" | "elapsed">) => readonly HeaderRow[]
}

interface HeaderValues {
  readonly choice: readonly string[]
  readonly tabs: number
}

function applyEdit(values: HeaderValues, edit: HeaderEdit): HeaderValues {
  return edit.kind === "tabs" ? { ...values, tabs: edit.count } : { ...values, choice: changeHeaderChoice(values.choice, edit) }
}

function statisticsOf(session: HeaderSession, compactionThreshold: number | undefined): HeaderStatistics {
  const row = session.summary() ?? undefined
  return headerStatistics({ budget: session.budget(), row, ...sessionHeaderTime(row, session.elapsed()), compactionThreshold })
}

/** The one owner of the terminal header: what the person chose, what each
 *  reading says for the chat in front, and what fits. The header draws it and
 *  the header editor edits it, so the editor's words always match the header. */
export function createHeaderDisplay(deps: HeaderDisplayDeps): HeaderDisplay {
  const { signals, settings } = deps
  const [draft, setDraft] = createSignal<HeaderChange>()
  const [pending, setPending] = createSignal<readonly HeaderEdit[]>([])
  const [editing, setEditing] = createSignal(false)

  // The configuration is unpublished while the runtime restarts. The header
  // stays as it was meanwhile (PI-INTERACTION-062).
  const saved = createMemo<HeaderValues | undefined>((held) => settings.header() ?? held)
  // Each edit applies again without effect once its value is published, so an
  // edit that is still being saved never flickers back.
  const values = createMemo((): HeaderValues => {
    const change = draft()
    const base = saved() ?? { choice: [], tabs: DEFAULT_HEADER_TABS }
    return [...pending(), ...(change === undefined ? [] : [change])].reduce(applyEdit, base)
  })

  const compose = (sessionId: Accessor<string | undefined>, statistics: HeaderStatistics | undefined, isEditing: boolean) => {
    const id = sessionId()
    return composeHeader({
      choice: values().choice,
      editing: isEditing,
      enabled: signals.moduleSelection()?.moduleIds,
      views: {
        surface: "terminal", statistics,
        project: projectNameOf(signals.projectRoot()),
        directory: (id === undefined ? undefined : signals.sessionRow(id)?.executionCwd) ?? signals.projectRoot(),
        branch: signals.branch(id),
        branchUpdating: signals.branchUpdating(id),
        read: createDomainReader(signals.modules, sessionId, () => signals.runtimeHealth().kind !== "faulted"),
      },
    })
  }

  const foreground: HeaderSession = {
    budget: () => {
      const id = signals.foregroundId()
      return id === undefined ? undefined : signals.budgetView(id)
    },
    summary: signals.foregroundSummary,
    elapsed: signals.elapsed,
  }
  const statistics = createMemo((): HeaderStatistics | undefined => {
    if (signals.sessionState() === null) return undefined
    const id = signals.foregroundId()
    // A side question adds usage but no transcript block, so a chat stays an
    // empty new chat with known statistics; those stay visible (PI-INTERACTION-006).
    const budget = foreground.budget()
    const recordedUsage = budget !== undefined && !budget.totalsLoading && (budget.tokens > 0 || budget.cost > 0)
    if (!recordedUsage && isEmptyNewChat(signals.foregroundSummary(), id === undefined ? undefined : signals.outputView(id))) return undefined
    return statisticsOf(foreground, signals.display.compactionThreshold)
  })
  const contextCopy = createMemo(() => {
    const current = statistics()
    return current?.context === undefined ? null : contextGaugeCopy(current.context, current.updating)
  })
  const totalValue = createMemo(() => totalValueCopy(statistics()))

  const composed = createMemo(() => compose(signals.foregroundId, statistics(), editing()))
  const withText = createMemo(() => composed().chosen.filter((row) => row.parts.length > 0))
  const layout = createMemo(() => layoutHeader({
    columns: deps.columns(), open: deps.openTabs(), keep: values().tabs,
    readings: withText().map((row, index) => readingColumns(row) + 2 * READING_PADDING + (index === 0 ? 0 : READING_DOT.length)),
  }))

  const drawn = createMemo(() => withText().slice(0, layout().readingsShown))

  async function save(edit: HeaderEdit): Promise<void> {
    batch(() => { setDraft(undefined); setPending((edits) => [...edits, edit]) })
    try {
      const result = await (edit.kind === "tabs" ? settings.updateHeaderTabs(edit.count) : settings.changeHeader(edit))
      if (!result.ok) throw result.error
      if (result.notice !== undefined) deps.showToast({ message: result.notice, variant: "warning" })
    } catch (error) {
      deps.showToast({ message: `Header update failed: ${errorMessage(error)}`, variant: "error" })
    } finally {
      setPending((edits) => edits.filter((candidate) => candidate !== edit))
    }
  }

  return {
    chosen: () => composed().chosen,
    others: () => composed().others,
    drawn,
    layout,
    keptTabs: () => values().tabs,
    contextCopy,
    contextTokens: () => statistics()?.context?.contextPromptTokens ?? 0,
    contextContents: () => contextContentsCommand({ enabled: signals.moduleSelection()?.moduleIds }),
    totalValueCopy: totalValue,
    move: (id, others, index) => {
      const next = others[index]
      if (next !== undefined) return { kind: "move", id, before: next }
      // The end of `others` can sit before chosen readings that do not show,
      // so the reading goes right behind the last one, not to the end of the choice.
      const rest = values().choice.filter((candidate) => candidate !== id)
      const last = others.at(-1)
      return { kind: "move", id, before: (last === undefined ? undefined : rest[rest.indexOf(last) + 1]) ?? null }
    },
    preview: setDraft,
    save,
    saving: () => pending().length > 0,
    editing,
    setEditing,
    readingsOf: (session) => {
      const read = statisticsOf(session, signals.display.compactionThreshold)
      // While an agent's totals load, its time is not known either.
      return compose(session.sessionId, read.loading ? { ...read, elapsedMs: 0 } : read, false).chosen
    },
  }
}
