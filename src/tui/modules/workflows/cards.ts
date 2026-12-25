import { createContext, createSignal, useContext } from "solid-js"
import type { RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import type { WorkflowDetail } from "../../../protocol/modules/workflows.js"
import { dispatchInterrupt, resumeMutation, resumeNotice, type ControlRefusal } from "../../../protocol/client/work/session-controls.js"
import { workflowAgentOpenTarget, type WorkflowAgentTarget } from "../../../protocol/client/work/workflow/workflow-agent.js"
import type { WorkflowAgentState } from "../../../infra/substrate/events/output-blocks.js"
import type { WorkflowCardChoices } from "../../../protocol/client/work/workflow/workflow-card.js"
import type { FrontendWorkflowView, WorkflowAgentLive, WorkflowLiveView } from "../../../protocol/session/workflow-view-protocol-types.js"
import type { WorkflowRoleReadings } from "./serving-labels.js"
import type { WorkflowModelSettingsCache } from "../../../protocol/client/work/workflow/workflow-model-settings.js"

/** What a workflow card in a transcript reads beyond its block: the
 *  workflow's view and live state, which it folds while its run goes on or
 *  once a person made a choice; the workflow's held detail, whose row
 *  admits its header's Interrupt, Resume, or Restart; the role readings of
 *  its agents' sessions, which name the model that serves each agent; the
 *  choices a person made on each card, which outlive the card's rows as the
 *  transcript scrolls; and the agent view that an agent line opens over the
 *  chat. A transcript without a provider draws each card from its block
 *  alone. */
export interface WorkflowCards extends WorkflowRoleReadings {
  /** Shows a workflow's view and live state until the release. */
  follow(sessionId: string): { release(): void }
  view(sessionId: string): FrontendWorkflowView | undefined
  live(sessionId: string): readonly WorkflowAgentLive[]
  /** Holds a workflow's detail while a card shows it, until the release. */
  hold(sessionId: string): { release(): void }
  row(workflowId: string): WorkflowDetail | undefined
  choices(cardId: string): WorkflowCardChoices | undefined
  choose(cardId: string, choices: WorkflowCardChoices): void
  interrupt(row: WorkflowDetail): void
  resume(row: WorkflowDetail): void
  restart(row: WorkflowDetail): void
  /** Opens the run's full-size card over `chatSessionId`, the chat that shows
   *  the card. A forked chat shows the cards of runs that another chat
   *  launched. */
  openRun(workflowId: string, chatSessionId: string | undefined): void
  /** Opens an agent's view over the chat that shows the card: an agent
   *  that runs follows its item, and one that settled stays pinned. */
  openAgent(workflowId: string, agent: { readonly agentNodeId: string; readonly state: WorkflowAgentState }, chatSessionId: string | undefined): void
  /** Opens the run's model settings at the record of an agent that has not started. */
  configure(workflowId: string, agentNodeId: string): void
  /** The model settings that name what agents that have not started start with. */
  readonly models: WorkflowModelSettingsCache
}

const WorkflowCardsContext = createContext<WorkflowCards>()

export const WorkflowCardsProvider = WorkflowCardsContext.Provider

export function useWorkflowCards(): WorkflowCards | undefined {
  return useContext(WorkflowCardsContext)
}

/** The terminal's one source of workflow cards, over its caches. */
export function createWorkflowCards(deps: {
  readonly views: { view(sessionId: string): FrontendWorkflowView | undefined; retain(sessionId: string): { release(): void } }
  readonly live: { view(sessionId: string): WorkflowLiveView | undefined; retain(sessionId: string): { release(): void } }
  readonly details: { retain(workflowId: string): { release(): void }; view(workflowId: string): WorkflowDetail | undefined }
  readonly roles: WorkflowRoleReadings
  readonly client: Pick<RuntimeClient, "dispatch">
  /** Shows a refusal, or the info notice of a Resume that is starting. */
  readonly report: (notice: { readonly reason: string; readonly variant: ControlRefusal["variant"] | "info" }) => void
  readonly openRun: WorkflowCards["openRun"]
  readonly openAgent: (workflowId: string, target: WorkflowAgentTarget, chatSessionId: string | undefined) => void
  readonly configure: (workflowId: string, agentNodeId: string) => void
  readonly models: WorkflowModelSettingsCache
}): WorkflowCards {
  const [choices, setChoices] = createSignal<ReadonlyMap<string, WorkflowCardChoices>>(new Map())
  return {
    roleView: deps.roles.roleView,
    follow(sessionId) {
      const holds = [deps.views.retain(sessionId), deps.live.retain(sessionId)]
      return { release() { for (const hold of holds) hold.release() } }
    },
    view: (sessionId) => deps.views.view(sessionId),
    live: (sessionId) => deps.live.view(sessionId)?.agents ?? [],
    hold: (sessionId) => deps.details.retain(sessionId),
    row: (sessionId) => deps.details.view(sessionId),
    choices: (cardId) => choices().get(cardId),
    choose(cardId, next) {
      setChoices((current) => new Map([...current, [cardId, next]]))
    },
    interrupt(row) {
      void dispatchInterrupt(deps.client, row).then((refusal) => { if (refusal !== undefined) deps.report(refusal) })
    },
    resume(row) {
      void deps.client.dispatch(resumeMutation(row)).then((result) => {
        if (!result.ok) deps.report({ reason: result.error, variant: "error" })
        const notice = resumeNotice(result)
        if (notice) deps.report({ reason: notice, variant: "info" })
      })
    },
    restart(row) {
      void deps.client.dispatch({ type: "workflow.restart", workflowId: row.workflowId }).then((result) => { if (!result.ok) deps.report({ reason: result.error, variant: "error" }) })
    },
    openRun: deps.openRun,
    openAgent: (workflowId, agent, chatSessionId) => deps.openAgent(workflowId, workflowAgentOpenTarget(agent), chatSessionId),
    configure: deps.configure,
    models: deps.models,
  }
}
