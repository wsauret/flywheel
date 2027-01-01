import { createMemo, createSignal, onCleanup, createEffect, type Accessor } from "solid-js"
import type { ModelAssignmentRow, ModelOptionRow, ModelSelectionSlot, RuntimeModelAssignmentScope } from "../../../../../protocol/auth/model-assignment-protocol-types.js"
import type { RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import { modelScopeRestriction } from "../../../../../protocol/client/format.js"
import { shownOf, standsIn, type Held } from "../../../../../protocol/runtime/reading.js"
import { catalogRevision, readWorkflowModelSettings, type WorkflowModelSettings } from "../../../../../protocol/client/work/workflow/workflow-model-settings.js"
import { defaultRoleSlots, sameSlot } from "../../../../../orchestration/config/models/role-selection.js"
import { isProfileModelRole } from "../../../../../protocol/auth/brief-role-id.js"
import type { ModelModalScope } from "../../../../modals/model/model-modal-scope.js"
import { authSource } from "../../../state/create-auth-status-cache.js"
import { createLiveReading, createReading } from "../../../state/domains/create-reading.js"

/** The run whose model settings open, and the agent record whose row the
 *  list selects. */
export interface WorkflowModelsTarget {
  readonly workflowId: string
  readonly definitionId?: string
  /** Holds the auth of the run's profile, which the run's detail publishes,
   *  and calls `published` with each new catalog revision of it. */
  readonly observeCatalog: (published: (auth: RuntimeAuthView) => void) => { dispose(): void }
}

/** The rows of the Models list, with the scope that they were read from. A write takes its target from here. */
export interface ModelList {
  readonly scope: RuntimeModelAssignmentScope
  readonly rows: readonly ModelAssignmentRow[]
  /** The phases of a workflow run, which group its rows. */
  readonly workflow?: Pick<WorkflowModelSettings, "phases" | "declares">
}

/** The models of one seat, with the scope and the seat that they were read for. */
export interface ModelChoices {
  readonly scope: RuntimeModelAssignmentScope
  readonly slot: ModelSelectionSlot
  readonly options: readonly ModelOptionRow[]
  /** The seat's own row, whose profile entry a save expects. */
  readonly seat: ModelAssignmentRow | undefined
}

/** The scope and the auth that name the content of one reading. */
interface ContentOwner {
  readonly scope: ModelModalScope
  readonly auth: RuntimeAuthView | undefined
}

/** The readings of one chat, one agent or one run. They outlive a close, so a reopened list shows its rows at once.
 *  Each list waits for the auth of its scope. A new revision of that auth or of the settings reads it again. */
export function createModelReadings(client: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">, input: {
  readonly sessionId: string | undefined
  readonly workflow: WorkflowModelsTarget | undefined
  readonly open: Accessor<boolean>
  /** False for one agent's own picker, which never shows the defaults. */
  readonly comparesDefaults: Accessor<boolean>
  /** The scope that the person chose. */
  readonly scope: Accessor<ModelModalScope>
  /** Whether the list was on screen since the modal opened. Effort alone never reads it. */
  readonly listed: Accessor<boolean>
  /** The seat whose picker is open. */
  readonly slot: Accessor<ModelSelectionSlot | undefined>
  readonly workflowAgent: Accessor<boolean>
  /** Changes when the configuration or the enabled modules change. */
  readonly settingsRevision: Accessor<string>
}) {
  const { sessionId, workflow } = input
  const session = createLiveReading(() => sessionId === undefined ? undefined : authSource(client, { kind: "session", sessionId }, input.open()))
  const defaults = createLiveReading(() => workflow || !input.comparesDefaults() ? undefined : authSource(client, { kind: "defaults" }, input.open()))
  const [runAuth, setRunAuth] = createSignal<RuntimeAuthView>()
  if (workflow) createEffect(() => {
    if (!input.open()) return
    const observed = workflow.observeCatalog(setRunAuth)
    onCleanup(observed.dispose)
  })

  const readScope = createMemo<RuntimeModelAssignmentScope>(() => workflow ? { kind: "workflow", workflowId: workflow.workflowId }
    : input.scope() !== "defaults" && sessionId !== undefined ? { kind: "session", sessionId } : { kind: "defaults" })
  const auth = (scope: ModelModalScope): RuntimeAuthView | undefined => workflow ? runAuth() : shownOf((scope === "defaults" ? defaults : session).held())
  /** The catalog that the lists of the chosen scope come from, or undefined until the auth has answered. A run's rows
   *  prepare their own catalog, and an auth that cannot be read holds no list back. */
  const catalog = createMemo<string | undefined>(() => {
    const view = auth(input.scope())
    if (view !== undefined) return catalogRevision(view)
    return workflow || (input.scope() === "defaults" ? defaults : session).held().kind === "failed" ? "unknown" : undefined
  })
  const revision = () => `${catalog()}/${input.settingsRevision()}`
  const profileKeys = { session: createProfileKey(() => auth("session")), defaults: createProfileKey(() => auth("defaults")) }
  /** Names whose rows the readings want. Another profile is another scope, because its rows are other entries. */
  const scopeKey = createMemo(() => {
    const scope = readScope()
    return `${scope.kind === "session" ? `session:${scope.sessionId}` : scope.kind}${profileKeys[input.scope() === "defaults" ? "defaults" : "session"]()}`
  })

  const readList = async (scope: RuntimeModelAssignmentScope): Promise<ModelList> => {
    if (scope.kind !== "workflow") return { scope, rows: await client.query({ type: "modelAssignments", scope, slots: defaultRoleSlots() }) }
    const { phases, declares } = await readWorkflowModelSettings(client, scope.workflowId)
    return { scope, rows: phases.flatMap(({ rows }) => rows), workflow: { phases, declares } }
  }
  const readChoices = async (scope: RuntimeModelAssignmentScope, slot: ModelSelectionSlot): Promise<ModelChoices> => {
    const [options, seats] = await Promise.all([
      client.query({ type: "modelOptions", scope, slot }),
      client.query({ type: "modelAssignments", scope, slots: [slot] }),
    ])
    return { scope, slot, options, seat: seats.find((row) => sameSlot(row.slot, slot)) }
  }
  const list = createReading<ModelList>(client, () => {
    return { key: scopeKey(), revision: revision(), read: input.open() && input.listed() && catalog() !== undefined ? () => readList(readScope()) : undefined }
  })
  const choices = createReading<ModelChoices>(client, () => {
    const slot = input.slot()
    if (slot === undefined) return undefined
    return { key: `${scopeKey()}/${slot.roleId}`, revision: revision(), read: input.open() && catalog() !== undefined ? () => readChoices(readScope(), slot) : undefined }
  })
  /** What names the content of `held`: the chosen scope and its auth, or the last ones while their rows stand in. */
  const ownerOf = (held: Accessor<Held<unknown>>) => createMemo<ContentOwner | undefined>((previous) =>
    previous && standsIn(held()) ? previous : { scope: input.scope(), auth: auth(input.scope()) })

  /** Why one write cannot reach both scopes, once both profiles are known. */
  const restriction = createMemo(() => {
    const [chat, fresh] = [auth("session"), auth("defaults")]
    return input.workflowAgent() || (chat && fresh) ? modelScopeRestriction(input.workflowAgent(), chat?.profile.id, fresh?.profile.id) : undefined
  })
  /** Whether Both has to wait, because a profile of this opening is not known yet. */
  const bothWaits = createMemo(() => [session, defaults].some(({ held }) => !answered(held())))
  /** Whether the open picker edits a seat of the profile, which has one owner in every scope. */
  const profileOwned = createMemo(() => { const slot = input.slot(); return slot !== undefined && isProfileModelRole(slot.roleId) })
  return {
    list: { ...list, owner: ownerOf(list.held) }, choices: { ...choices, owner: ownerOf(choices.held) },
    defaults, scopeKey, restriction, bothWaits, profileOwned,
  }
}

/** The part of a scope's key that names its profile. It is empty for the first profile that is known, because a run's
 *  rows can arrive before its auth and stay its own. */
function createProfileKey(auth: Accessor<RuntimeAuthView | undefined>): Accessor<string> {
  const first = createMemo<string | undefined>((known) => known ?? auth()?.profile.id)
  return createMemo(() => { const id = auth()?.profile.id; return id === undefined || id === first() ? "" : `@${id}` })
}

function answered(held: Held<unknown>): boolean {
  return held.kind === "ready" && held.current && held.newer === undefined
}
