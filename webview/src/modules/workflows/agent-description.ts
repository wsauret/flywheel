import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import { NEXT_AGENT_LABEL, workflowAgentBand, workflowAgentLine, workflowAgentTitle, type WorkflowAgentBand, type WorkflowAgentLine, type WorkflowAgentModel } from "../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { workflowOutline } from "../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowRunName } from "../../../../src/protocol/client/work/workflow/workflow-card.js"
import { sessionServingLabel } from "../../../../src/protocol/auth/role-protocol-types.js"
import type { HeaderAction, HeaderFact, HeaderPlace } from "../../app/toolbar/header-place.js"
import type { WebModuleClientHost } from "../../web-module-client.js"
import { summaryOf } from "../../client/session/view-state.js"
import { createSessionReading } from "../../app/transcript/blocks/agents/session-reading.js"
import { WORKFLOW_TEXT_GLYPH } from "../../app/controls/icons.js"
import { workflowCut, type createWorkflowNavigation, type WorkflowPlace } from "./navigation.js"
import type { WorkflowReading } from "./inspection.js"

export type WorkflowAgentPlace = Extract<WorkflowPlace, { kind: "agent" }>

/** What the header of an agent view says, on a wide pane in its own lines and
 *  on a narrow pane in the session header (PI-INTERACTION-304). */
export interface WorkflowAgentDescription {
  readonly model: Accessor<WorkflowAgentModel | undefined>
  readonly band: Accessor<WorkflowAgentBand>
  readonly line: Accessor<WorkflowAgentLine>
  /** Whether the view shows an earlier session of the agent. */
  readonly historical: Accessor<boolean>
}

/** Describes the agent at `place`, with a clock that ticks only while that agent runs. */
export function createWorkflowAgentDescription(options: {
  readonly host: Pick<WebModuleClientHost, "state">
  readonly place: Accessor<WorkflowAgentPlace | undefined>
  readonly reading: Accessor<WorkflowReading>
  readonly model: Accessor<WorkflowAgentModel | undefined>
}): WorkflowAgentDescription {
  const { place, reading, model } = options
  const { state } = options.host
  const roles = createSessionReading(() => place()?.target.historySessionId ?? model()?.sessionId, untrack(() => ({ get: state().roleAssignments, subscribe: state().subscribeRoleAssignments })))
  const chat = createMemo(() => summaryOf(state(), place()?.chatSessionId)?.title || "Session")
  const band = createMemo(() => {
    const { view, detail, live } = reading()
    // Without an open agent nothing draws the band, so no update folds the plan for it.
    const loaded = place() !== undefined && view?.attemptsStatus === "loaded" ? view : undefined
    return workflowAgentBand(place()?.origin ?? "chat", { chat: chat(), workflow: workflowRunName(loaded, detail?.title) },
      loaded && workflowOutline(loaded, workflowCut(reading()), live))
  })
  const [now, setNow] = createSignal(Date.now())
  const clockRuns = createMemo(() => model()?.running === true)
  createEffect(() => {
    if (!clockRuns()) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })
  return {
    model, band,
    line: createMemo(() => workflowAgentLine(model(), sessionServingLabel(roles()), now())),
    historical: createMemo(() => { const past = place()?.target.historySessionId; return past !== undefined && past !== model()?.sessionId }),
  }
}

/** The agent view as the narrow session header shows it (PI-INTERACTION-304). */
export function workflowAgentHeaderPlace(options: {
  readonly state: WebModuleClientHost["state"]
  readonly place: WorkflowAgentPlace
  readonly reading: WorkflowReading
  readonly agent: WorkflowAgentDescription
  readonly navigation: Pick<ReturnType<typeof createWorkflowNavigation>, "sessionId" | "back" | "move" | "history" | "openCard">
}): HeaderPlace {
  const { place, navigation } = options
  const model = options.agent.model()
  const band = options.agent.band()
  const line = options.agent.line()
  const { view } = options.reading
  const sessionId = navigation.sessionId()
  const title = summaryOf(options.state(), sessionId)?.title ?? (model && view?.attemptsStatus === "loaded" ? workflowAgentTitle(view, model.agentNodeId) : undefined)
  const persona = line.how.find(({ kind }) => kind === "persona")?.text
  const facts: readonly (HeaderFact | undefined)[] = [
    line.phase === undefined ? undefined : { id: "phase", label: "Phase", text: line.phase },
    line.name === undefined ? undefined : { id: "agent", label: "Agent", text: line.name },
    persona === undefined ? undefined : { id: "persona", label: "Persona", text: persona },
    line.facts.length === 0 ? undefined : { id: "state", label: "State", text: line.facts.map(({ text }) => text).join(" · ") },
  ]
  const actions: HeaderAction[] = [{
    id: "workflow", glyph: WORKFLOW_TEXT_GLYPH, label: band.name,
    // A line too narrow for the whole count wraps between its parts, never inside one.
    value: band.progress?.label.map(({ text }) => text.replaceAll(" ", "\u00a0")).join("\u00a0· "),
    // An agent that the card opened has that card one entry back. Another
    // entry for it would make Back alternate between the two.
    run: () => { if (place.origin === "card") navigation.back(); else navigation.openCard(place.workflowId, place.chatSessionId) },
  }]
  if (model) actions.push(
    { id: "previous", label: "Previous agent", staysOpen: true, run: () => { navigation.move(-1) } },
    { id: "next", label: NEXT_AGENT_LABEL, value: model.position, staysOpen: true, run: () => { navigation.move(1) } },
    ...model.history.map((past, index) => ({ id: `run:${past.sessionId}`, label: `Earlier run ${index + 1}`, run: () => navigation.history(past.sessionId) })),
  )
  if (options.agent.historical()) actions.push({ id: "latest", label: "Latest run", run: () => navigation.history(undefined) })
  return {
    id: `workflow:${place.workflowId}`,
    ...(title === undefined ? {} : { title }),
    ...(model === undefined || sessionId !== undefined ? {} : { sessionless: { mark: model.state === "failed" ? "failed" : model.running ? "working" : undefined } }),
    back: { label: `Back to ${band.back}`, run: () => { navigation.back() } },
    actions,
    facts: facts.filter((fact) => fact !== undefined),
  }
}