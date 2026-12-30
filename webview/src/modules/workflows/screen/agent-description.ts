import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import { NEXT_AGENT_LABEL, workflowAgentBand, workflowAgentLine, workflowAgentTitle, type WorkflowAgentBand, type WorkflowAgentLine, type WorkflowAgentModel } from "../../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { workflowOutline } from "../../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowRunName } from "../../../../../src/protocol/client/work/workflow/workflow-card.js"
import { sessionServingLabel, type RoleAssignmentView } from "../../../../../src/protocol/auth/role-protocol-types.js"
import { hold, IDLE, READING, readingOf, shownOf, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import type { HeaderAction, HeaderFact, HeaderPlace } from "../../../app/toolbar/header-place.js"
import type { WebModuleClientHost } from "../../../web-module-client.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { createSessionReading } from "../../../client/reading/session-reading.js"
import { WORKFLOW_TEXT_GLYPH } from "../../../app/controls/icons.js"
import { workflowCut, type createWorkflowNavigation, type WorkflowPlace } from "../navigation.js"
import { planOf, type WorkflowReading } from "../inspection.js"

export type WorkflowAgentPlace = Extract<WorkflowPlace, { kind: "agent" }>

/** Whether `place` shows an earlier run of its agent. The session of the last
 *  attempt is not one while a new attempt waits for its own. */
export function showsEarlierRun(place: WorkflowAgentPlace, model: WorkflowAgentModel | undefined): boolean {
  return place.target.historySessionId !== undefined && place.target.historySessionId !== model?.shownSessionId
}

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
  /** The agent's own session, which the view shows, or undefined while the agent has none. */
  const shownSession = () => place()?.target.historySessionId ?? model()?.shownSessionId
  // Each view names its session, because the reading moves to another session only after the memo below has run.
  const roles = createSessionReading(shownSession, untrack(() => {
    const { roleAssignments, subscribeRoleAssignments } = state()
    return {
      get: (sessionId: string) => ({ sessionId, view: roleAssignments(sessionId) }),
      subscribe: (sessionId: string, listener: (of: { readonly sessionId: string; readonly view: RoleAssignmentView | undefined } | undefined) => void) =>
        subscribeRoleAssignments(sessionId, view => listener({ sessionId, view })),
    }
  }))
  // The label of one agent stays while the session of its new attempt is read. Another agent's never stands in.
  const seat = createMemo<{ readonly agent: string | undefined; readonly label: Held<string | undefined> }>((shown) => {
    const agent = model()?.agentNodeId
    const sessionId = shownSession()
    const answer = roles()
    const read = answer?.view === undefined || answer.sessionId !== sessionId ? READING : { kind: "ready" as const, value: sessionServingLabel(answer.view) }
    return { agent, label: hold(shown.agent === agent ? shown.label : IDLE, sessionId, read) }
  }, { agent: undefined, label: IDLE })
  const chat = createMemo(() => summaryOf(state(), place()?.chatSessionId)?.title || "Session")
  const band = createMemo(() => {
    const { detail, live } = reading()
    // Without an open agent nothing draws the band, so no update folds the plan for it.
    const plan = place() === undefined ? undefined : planOf(reading())
    return workflowAgentBand(place()?.origin ?? "chat", { chat: chat(), workflow: workflowRunName(plan, detail?.title) },
      plan && workflowOutline(plan, workflowCut(reading()), live))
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
    line: createMemo(() => workflowAgentLine(model(), shownOf(seat().label), now())),
    historical: createMemo(() => { const at = place(); return at !== undefined && showsEarlierRun(at, model()) }),
  }
}

interface HeaderPlaceOptions {
  readonly state: WebModuleClientHost["state"]
  readonly place: Accessor<WorkflowAgentPlace | undefined>
  readonly reading: Accessor<WorkflowReading>
  readonly agent: WorkflowAgentDescription
  readonly navigation: Pick<ReturnType<typeof createWorkflowNavigation>, "sessionId" | "back" | "move" | "history" | "openCard">
}

/** The agent view as the narrow session header shows it (PI-INTERACTION-304).
 *  On a move to another agent, or to a new attempt of the same one, the last
 *  agent stays under its own name until the plan and the row of the next one
 *  have answered. It leaves when one of them cannot be read (PI-INTERACTION-298). */
export function createWorkflowAgentHeaderPlace(options: HeaderPlaceOptions): Accessor<HeaderPlace | undefined> {
  const { place } = options
  const held = createMemo<Held<HeaderPlace>>((shown) => {
    const at = place()
    if (at === undefined) return IDLE
    const answer = placeReading(options, at)
    const scope = [at.workflowId, at.target.agentNodeId, options.state().sessionId].join(" ")
    return hold(shown, scope, answer.kind === "ready" ? { kind: "ready", value: describePlace(options, at) } : answer)
  }, IDLE)
  return createMemo(() => {
    const at = place()
    const shown = held()
    if (at === undefined) return undefined
    if (shown.kind !== "ready") return describePlace(options, at)
    return shown.current ? shown.value : { ...shown.value, back: backOf(options), updating: true as const }
  })
}

/** Whether the plan of `place` and the row of the session under it have answered. */
function placeReading(options: HeaderPlaceOptions, place: WorkflowAgentPlace): Reading<unknown> {
  const { plan } = options.reading()
  // The reading moves to another run only after the place has.
  const answer = plan.kind === "idle" || plan.scope !== place.workflowId ? READING : readingOf(plan)
  const state = options.state()
  if (answer.kind !== "ready" || summaryOf(state, state.sessionId) !== undefined) return answer
  return state.opening?.failure === undefined ? READING : { kind: "failed", cause: state.opening.failure }
}

const backOf = ({ agent, navigation }: HeaderPlaceOptions): HeaderPlace["back"] => ({ label: `Back to ${agent.band().back}`, run: () => { navigation.back() } })

/** What the header shows of the agent at `place`, as far as its plan is read. */
function describePlace(options: HeaderPlaceOptions, place: WorkflowAgentPlace): HeaderPlace {
  const { navigation } = options
  const model = options.agent.model()
  const band = options.agent.band()
  const line = options.agent.line()
  const reading = options.reading()
  const plan = planOf(reading)
  const state = options.state()
  const sessionId = navigation.sessionId()
  // Until the plan answers, the header shows the session that the person left, under that session's name.
  const unread = reading.plan.kind !== "ready" && reading.plan.kind !== "failed"
  const title = summaryOf(state, sessionId)?.title ?? (model && plan && workflowAgentTitle(plan, model.agentNodeId))
    ?? (unread && summaryOf(state, state.sessionId) ? undefined : band.name)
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
    { id: "previous", label: "Previous agent", staysOpen: true, relative: true, run: () => { navigation.move(-1) } },
    { id: "next", label: NEXT_AGENT_LABEL, value: model.position, staysOpen: true, relative: true, run: () => { navigation.move(1) } },
    ...model.history.map((past, index) => ({ id: `run:${past.sessionId}`, label: `Earlier run ${index + 1}`, run: () => navigation.history(past.sessionId) })),
  )
  if (options.agent.historical()) actions.push({ id: "latest", label: "Latest run", run: () => navigation.history(undefined) })
  return {
    id: `workflow:${place.workflowId}`,
    ...(title === undefined ? {} : { title }),
    ...(unread || sessionId !== undefined ? {} : { sessionless: { mark: model?.state === "failed" ? "failed" : model?.running ? "working" : undefined } }),
    back: backOf(options),
    actions,
    facts: facts.filter((fact) => fact !== undefined),
  }
}
