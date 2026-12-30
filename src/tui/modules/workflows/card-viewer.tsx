/** @jsxImportSource @opentui/solid */

import { useTerminalSize } from "@tui/context/terminal-size.js"
import { bold as stBold, fg as stFg, StyledText, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import { createMemo, createSignal, Show, untrack, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { createKeyedListSelection } from "../../components/modal/select/create-keyed-list-selection.js"
import { useListSelectionReveal } from "../../components/modal/scroll/use-list-selection-reveal.js"
import type { RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import { childCardFinal, dispatchInterrupt, resumeMutation, resumeNotice, workflowCardControls, type ChildCancelOptions, type ControlRefusal } from "../../../protocol/client/work/session-controls.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { workflowCard, workflowCardChoice, workflowCardNotice, workflowCardSettled, workflowRunConfigurable, workflowRunName, workflowRunState, type WorkflowCardChoices } from "../../../protocol/client/work/workflow/workflow-card.js"
import { workflowOutline } from "../../../protocol/client/work/workflow/workflow-outline.js"
import { workflowAgentOpenTarget, type WorkflowAgentTarget } from "../../../protocol/client/work/workflow/workflow-agent.js"
import { shownOf } from "../../../protocol/runtime/reading.js"
import { ReadingView } from "../../components/modal/reading-view.js"
import { asksRetry, READING_RETRY_HOTKEY } from "../../components/modal/reading-retry.js"
import type { WorkflowInspection } from "./inspection.js"
import { createWorkflowServingLabels, type WorkflowRoleReadings } from "./serving-labels.js"
import type { WorkflowModelSettingsCache } from "../../../protocol/client/work/workflow/workflow-model-settings.js"
import { formatElapsed, formatCostSplit } from "../../../protocol/client/format.js"
import { activeTimeMs } from "../../../protocol/client/work/session-time.js"
import { useTheme } from "@tui/context/theme.js"
import { useTickPool } from "@tui/context/tick-pool-context.js"
import { useHoverHighlight } from "@tui/components/controls/use-hover-highlight.js"
import { workflowFullCardRows, type WorkflowCardAction, type WorkflowCardRow, type WorkflowFullCardRows } from "@tui/transcript/output-blocks/agents/workflow-card.js"
import { hitsDrawnContent } from "@tui/terminal/content-hit.js"

/** The columns that every row leaves free for the scroll bar and the gap before it, so that the bar covers no time and no
 *  row moves when it appears. */
const SCROLL_BAR_WIDTH = 2
const NO_ROWS: WorkflowFullCardRows = { rows: [], bar: undefined }
/** The card's keys; `m` opens the run's model settings while its run can
 *  still start an agent. */
const cardViewerKeys = (models: boolean): string => `↑↓ select · enter open · ${models ? "m models · " : ""}→ expand · ← fold · esc back`
import { bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { displayWidth, shareWidth, truncateToWidth } from "@tui/terminal/text.js"
import { Button } from "@tui/components/controls/button.js"
import { ModalFooter } from "@tui/components/modal/modal-footer.js"
import { ModalFrame, MODAL_FRAME_CLOSE_WIDTH, MODAL_FRAME_HORIZONTAL_INSET, modalFrameBackWidth, sessionViewerBodyHeight, sessionViewerWidth } from "@tui/components/modal/modal-frame.js"

type KeyEvent = { readonly name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; preventDefault?: () => void }

/** The keys of the full-size card. The viewer binds what each does once it
 *  mounts. */
export interface WorkflowCardViewerInput {
  onKey(event: KeyEvent): void
  bind(handlers: { readonly key: (event: KeyEvent) => void }): void
}

export function createWorkflowCardViewerInput(): WorkflowCardViewerInput {
  let key: (event: KeyEvent) => void = () => {}
  return {
    onKey(event) {
      event.preventDefault?.()
      key(event)
    },
    bind(handlers) { key = handlers.key },
  }
}

export interface WorkflowCardViewerProps extends WorkflowRoleReadings {
  readonly workflowId: string
  readonly inspectWorkflow: (workflowId: () => string) => WorkflowInspection
  readonly appService: Pick<RuntimeClient, "dispatch">
  /** The title of the view that the way back returns to. */
  readonly returnsTo: () => string | undefined
  readonly input: WorkflowCardViewerInput
  readonly active: Accessor<boolean>
  /** Back to the chat. */
  readonly onClose: () => void
  /** Opens an agent's view over this card. */
  readonly onOpenAgent: (target: WorkflowAgentTarget) => void
  /** Opens the run's model settings, at the record of the agent of
   *  `agentNodeId` when one is given. */
  readonly onOpenModels: (agentNodeId?: string) => void
  readonly models: WorkflowModelSettingsCache
  readonly showToast: (opts: { message: string; variant: "info" | "warning" | "error" | "success" }) => void
  /** Asks the person to confirm the Cancel of the workflow that `name` names. */
  readonly confirmCancel: (name: string, options?: ChildCancelOptions) => Promise<boolean>
}

/** The full-size card of a workflow: its whole plan, which replaces the
 *  workflow view. The title line names the way back to the chat, the
 *  workflow's name, its state, time, and cost, and the controls
 *  that its row admits. Every phase follows in run order, with every agent
 *  of an expanded phase in item order, and the plan bar and the keys stay
 *  pinned under the lines, which scroll. Up and Down select a line, Enter
 *  opens an agent or expands or folds a phase, Right expands, Left folds or
 *  moves from an agent to its phase, and Escape goes back to the chat. */
export function WorkflowCardViewer(props: WorkflowCardViewerProps) {
  const dimensions = useTerminalSize()
  const { theme } = useTheme()
  const workflowId = untrack(() => props.workflowId)
  const surface = untrack(() => props.inspectWorkflow(() => workflowId))
  const width = createMemo(() => sessionViewerWidth(dimensions().width))
  const contentWidth = () => width() - MODAL_FRAME_HORIZONTAL_INSET
  const height = createMemo(() => sessionViewerBodyHeight(dimensions().height))
  const row = surface.detail
  const live = surface.live
  const view = createMemo(() => shownOf(surface.plan()) ?? undefined)
  const run = createMemo(() => workflowRunState(view()?.state, row(), live()))
  const parked = () => run().parked
  const status = () => run().status
  const stateWord = () => run().label
  const outline = createMemo(() => { const loaded = view(); return loaded === undefined ? undefined : workflowOutline(loaded, stateWord(), live(), row() ?? undefined) })
  const configurable = () => workflowRunConfigurable(status())
  const modelLabel = createWorkflowServingLabels(() => outline(), props, { run: row, settings: untrack(() => props.models) })
  const [choices, setChoices] = createSignal<WorkflowCardChoices>()
  const card = createMemo(() => {
    const folded = outline()
    if (folded === undefined) return undefined
    const chosen = choices()
    return workflowCard(folded, { settled: workflowCardSettled(status()), size: "full", ...(chosen === undefined ? {} : { choices: chosen }) })
  })
  // Only a tick of a run that goes on advances the clock. The run's saved
  // detail arrives after the cut, so a clock read at each redraw would count
  // on until then.
  const ticking = createMemo(() => props.active() && status() === "active")
  const tick = useTickPool().createSharedTick(1000, ticking)
  const now = createMemo((held: number) => { tick(); return ticking() ? Date.now() : held }, Date.now())
  const [refusal, setRefusal] = createSignal<string>()
  const notice = () => refusal() ?? workflowCardNotice(row(), { status: status() }, card())
  // The card names the run by the title its launch gave it, as the inline
  // card does, and by the workflow's name when the launch gave none.
  const label = () => workflowRunName(view(), row()?.title)
  const rows = createMemo(() => {
    const folded = outline()
    const shown = card()
    if (folded === undefined || shown === undefined) return NO_ROWS
    return workflowFullCardRows({
      card: shown,
      status: status(),
      live: live(),
      ...(choices() === undefined ? {} : { choices: choices() }),
      width: contentWidth() - SCROLL_BAR_WIDTH,
      get now() { return now() },
      theme,
      outline: folded,
      modelLabel,
      selected: () => selection.key(),
    })
  })
  const keys = createMemo(() => rows().rows.filter(({ heading }) => !heading).map(({ key }) => key))
  // Lines read selection as they draw, after row membership is available.
  const selection = createKeyedListSelection(() => keys(), {
    initial: () => {
      const running = outline()?.phases.find(({ state }) => state === "running" || state === "parked")
      return running && `phase:${running.key}`
    },
    // A phase that ends folds its agents, so the highlight goes to the phase.
    parent: (key) => {
      const phase = outline()?.phases.find(({ agents }) => agents.some(({ agentNodeId }) => key === `agent:${agentNodeId}`))
      return phase && `phase:${phase.key}`
    },
  })
  const selectedKey = selection.key
  const setChosenKey = selection.choose
  const selectedRow = () => { const key = selectedKey(); return rows().rows.find((candidate) => candidate.key === key) }

  const report = (result: { ok: true; starting?: true; nothingToResume?: true } | { ok: false; error: string }): void => {
    setRefusal(result.ok ? undefined : result.error)
    if (!result.ok) props.showToast({ message: result.error, variant: "error" })
    const accepted = resumeNotice(result)
    if (accepted) props.showToast({ message: accepted, variant: "info" })
  }
  const reportRefusal = (failed: ControlRefusal | undefined): void => { if (failed) props.showToast({ message: `Interrupt failed: ${failed.reason}`, variant: failed.variant }) }
  // A final run offers nothing, whatever an older held row still admits.
  const admitted = createMemo(() => workflowCardControls(childCardFinal(status()) ? undefined : row(), false, parked(), view()))
  const controls = createMemo(() => {
    const current = row()
    const { primary, resumeBeside, stop: cancels } = admitted()
    const stop = cancels ? { type: "workflow.stop", workflowId: props.workflowId } as const : undefined
    return [
      ...(current === undefined || primary === undefined ? [] : [{
        label: primary === "interrupt" ? "Interrupt" : primary === "resume" ? "Resume" : "Restart",
        press: () => {
          const pressed = admitted().primary
          if (pressed === "interrupt") void dispatchInterrupt(props.appService, current).then(reportRefusal)
          else if (pressed === "resume") void props.appService.dispatch(resumeMutation(current)).then(report)
          else if (pressed === "restart") void props.appService.dispatch({ type: "workflow.restart", workflowId: current.workflowId }).then(report)
        },
      }]),
      ...(current === undefined || resumeBeside === undefined ? [] : [{ label: "Resume", press: () => { void props.appService.dispatch(resumeMutation(current)).then(report) } }]),
      ...(stop === undefined ? [] : [{ label: "Cancel", press: () => {
        void props.confirmCancel(label(), { kind: "workflow", interruptible: admitted().primary === "interrupt" })
          .then((confirmed) => confirmed ? props.appService.dispatch(stop) : undefined)
          .then((result) => { if (result !== undefined) report(result) })
          .catch((cause: unknown) => report({ ok: false, error: errorMessage(cause) }))
      } }]),
    ]
  })

  const act = (action: WorkflowCardAction): void => {
    switch (action.kind) {
      case "agent": props.onOpenAgent(workflowAgentOpenTarget(action)); return
      case "configure": props.onOpenModels(action.agentNodeId); return
      case "phase":
      case "counted":
        setChoices(workflowCardChoice(choices(), action, card(), status()))
        selection.choose(selectedKey())
        return
    }
  }
  const [scrollbox, setScrollbox] = createSignal<ScrollBoxRenderable>()
  const move = (offset: number): void => {
    const all = keys()
    const at = all.indexOf(selectedKey() ?? "")
    const next = all[Math.max(0, Math.min(all.length - 1, at + offset))]
    if (next !== undefined) setChosenKey(next)
  }
  const onKey = (event: KeyEvent): void => {
    if (asksRetry(event, surface.plan())) { surface.retryPlan(); return }
    const selected = selectedRow()
    switch (event.name) {
      case "escape": props.onClose(); return
      case "m": if (configurable()) props.onOpenModels(); return
      case "up": move(-1); return
      case "down": move(1); return
      case "home": setChosenKey(keys()[0]); return
      case "end": setChosenKey(keys().at(-1)); return
      case "pageup": move(-Math.max(1, height() - 6)); return
      case "pagedown": move(Math.max(1, height() - 6)); return
      case "return":
      case "enter": if (selected?.action !== undefined && selection.claim()) act(selected.action); return
      case "right":
        if (selected?.action?.kind === "phase" && !selected.expanded && selection.claim()) act(selected.action)
        return
      case "left":
        if (selected?.phaseKey !== undefined) setChosenKey(`phase:${selected.phaseKey}`)
        else if (selected?.action?.kind === "phase" && selected.expanded) { if (selection.claim()) act(selected.action) }
        else if (selection.claim()) props.onClose()
        return
    }
  }
  untrack(() => props.input.bind({ key: onKey }))
  useListSelectionReveal({
    viewport: scrollbox,
    revision: selection.revision,
    layout: () => [rows(), width(), height()],
    fixedKeys: () => rows().rows.map(({ key }) => key),
    selectedKey: selection.key,
    elements: () => [],
    reveal: (scroll) => {
      const key = selectedKey()
      if (key === undefined) return false
      scroll.scrollChildIntoView(`${props.workflowId}:${key}`)
      return true
    },
  })

  // The header's words and the way back in the columns that the controls
  // and the close affordance leave. A narrow header drops the cost.
  // Only a header that is still full cuts the way back and
  // the name, the longer one first, so the state, the time, and every
  // control stay, also at 60 columns.
  const header = createMemo(() => {
    const detail = row()
    const totals = detail?.totals
    const durationMs = detail ? activeTimeMs(detail.durationMs, detail.streamingStartedAt, now()) : 0
    const stats = {
      time: detail && !detail.totalsLoading && durationMs >= 1000 ? formatElapsed(durationMs) : "",
      cost: detail?.totalsLoading ? "totals loading" : totals ? formatCostSplit(totals.totalCost, totals.totalBilledCost) : "",
    }
    const word = stateWord()
    const state = [word === undefined ? "" : capitalized(word), stats.time]
    const shown = controls()
    const room = contentWidth() - (1 + shown.reduce((sum, control) => sum + displayWidth(control.label) + 2, 0) + Math.max(0, shown.length - 1)) - MODAL_FRAME_CLOSE_WIDTH
    const words = (name: string, ...stat: readonly string[]) => [`⚙ ${name}`, ...state, ...stat].filter(Boolean).join(" · ")
    const color = status() === "error" ? theme.error : status() === "paused" ? theme.warning : theme.primary
    // Only the word of a state that needs the person has its own color.
    const colored = (text: string) => {
      const at = word === undefined || color === theme.primary ? -1 : text.lastIndexOf(` · ${capitalized(word)}`) + 3
      const end = at + (word?.length ?? 0)
      const accent = stFg(theme.primary)
      return new StyledText((at < 3 ? [accent(text)] : [accent(text.slice(0, at)), stFg(color)(text.slice(at, end)), accent(text.slice(end))]).map((chunk) => stBold(chunk)))
    }
    const back = props.returnsTo() ?? "Session"
    const fitted = [words(label(), stats.cost), words(label())].find((text) => modalFrameBackWidth(back) + displayWidth(text) <= room)
    if (fitted !== undefined) return { back, title: fitted, colored: colored(fitted) }
    const shared = room - modalFrameBackWidth("") - displayWidth(words(""))
    // Below one column each, the way back gives up its words first: its
    // arrow still leads back, and the name keeps the column that is left.
    const [backWidth = 0, nameWidth = 0] = shared < 2 ? [0, shared] : shareWidth([displayWidth(back), displayWidth(label())], shared)
    const title = words(truncateToWidth(label(), nameWidth, "…"))
    return { back: truncateToWidth(back, backWidth, "…"), title, colored: colored(title) }
  })
  return <ModalFrame title={header().title} titleContent={<text ref={bindStyledTextContent(() => header().colored)} wrapMode="none" overflow="hidden" />} width={width()} onClose={props.onClose} back={{ label: header().back, onPress: props.onClose }}
    titleAccessory={<box flexDirection="row" gap={1} flexShrink={0}><Key each={controls()} by="label">{(control) => <Button label={control().label} onPress={() => control().press()} />}</Key></box>}>
    <box flexDirection="column" width={contentWidth()} height={height()} gap={0}>
      {/* A notice's later lines start under its first word. */}
      <Show when={notice()}>{(text) => <box flexDirection="row" paddingLeft={2} flexShrink={0}>
        <text fg={theme.warning} flexShrink={0}>{"! "}</text>
        <text fg={theme.warning} wrapMode="word" flexGrow={1} flexShrink={1} minWidth={0}>{text()}</text>
      </box>}</Show>
      <box height={1} flexShrink={0} />
      <box flexGrow={1} minHeight={0} flexDirection="column">
        <ReadingView of={surface.plan()} what="this workflow's plan" retry={{ hotkey: READING_RETRY_HOTKEY, run: surface.retryPlan }}>{() =>
          <Show when={view()} fallback={<text fg={theme.textMuted}>This workflow's plan is unavailable.</text>}>
            <scrollbox ref={setScrollbox} flexGrow={1} minHeight={0}>
              <Key each={rows().rows} by="key">{(line) => <CardLine id={`${props.workflowId}:${line().key}`} row={line} onPress={(action) => { if (selection.claim(keys().indexOf(line().key))) act(action) }} />}</Key>
            </scrollbox>
          </Show>
        }</ReadingView>
      </box>
      <box height={1} flexShrink={0} />
      {/* The run's model settings sit with its plan, so the header keeps
          its room for the run's state and its controls. */}
      <box flexDirection="row" flexShrink={0}>
        <box flexGrow={1} minWidth={0}><Show when={rows().bar}>{(bar) => <text ref={bindStyledTextContent(() => new StyledText([...bar().content(false)]))} wrapMode="none" overflow="hidden" />}</Show></box>
        <Show when={configurable()}><box flexShrink={0}><Button label="Models" onPress={() => props.onOpenModels()} /></box></Show>
      </box>
      <box paddingLeft={2} flexShrink={0}><ModalFooter rows={[cardViewerKeys(configurable())]} align="left" width={contentWidth() - 2} /></box>
    </box>
  </ModalFrame>
}

function capitalized(text: string): string {
  return text === "" ? text : `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`
}

/** One line of the full-size card, which a press selects and acts on. */
function CardLine(props: { readonly id: string; readonly row: Accessor<WorkflowCardRow>; readonly onPress: (action: WorkflowCardAction) => void }) {
  const hover = useHoverHighlight(() => props.row().action !== undefined, hitsDrawnContent)
  const content = createMemo(() => new StyledText([...props.row().content(hover.hovered())]))
  const press = (event: MouseEvent) => {
    const action = props.row().action
    if (action !== undefined && hitsDrawnContent(event)) props.onPress(action)
  }
  return <box id={props.id} flexShrink={0} {...hover.handlers} onMouseUp={press}>
    <text ref={bindStyledTextContent(content)} wrapMode="none" overflow="hidden" />
  </box>
}
