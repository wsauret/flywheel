import { AsyncLocalStorage } from "node:async_hooks"
import type { AsyncEventWriter, AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import type { KeyResolver } from "../../../../infra/providers/auth/resolve-key.js"
import { authDir } from "../../../../infra/platform/files/paths.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import type { ModelAssignmentRow, RuntimeGlobalDefaultRolesResult, RuntimeModelAssignmentScope, RuntimeModelAssignmentWriteScope, RuntimeSessionModelPlanQuery, RuntimeSessionModelPlanResult } from "../../../../protocol/auth/model-assignment-protocol-types.js"
import { modelScopeRestriction } from "../../../../protocol/client/format.js"
import { canonicalModelId } from "../../../../infra/providers/model-id.js"
import { TRAINING_ROUTES_REQUIRED } from "../../../../protocol/auth/provider-model-preference-protocol-types.js"
import type { RuntimeConfigOwner } from "../../../config/runtime-config-owner.js"
import type { FirstPartyModuleSnapshot } from "../../../module-contract/module-catalog.js"
import { ensureSessionAuthProfile, resolveSessionAuthProfile, type SessionAuthAdmission, type SessionAuthProfileSelection, type SessionAuthProfileMaterializer, type WorkflowAuthOwner, workflowAuthProfile } from "../../../auth/session-auth-profile.js"
import type { SessionManager } from "../../../session/manager.js"
import type { SessionStore } from "../../../session-store/types.js"
import type { WorkflowDeps } from "../../../agent-runtime/runner/workflow-deps.js"
import type { DefinitionAvailabilityOwner } from "../../../config/policy/definition-availability.js"
import { createRuntimeModelAssignmentService, type RuntimeModelAssignmentService } from "./model-assignment-service.js"
import type { RuntimeProviderModelEligibilityState } from "./provider-model-preference-service.js"
import type { SelectedModelRoute } from "../../../config/models/model-assignment-types.js"
import { enabledModelInfos } from "../../../config/models/model-assignment-providers.js"
import { accessProviderRegistry } from "../../../config/models/access-provider-registry.js"
import { enabledModelsFromEligibility } from "../../../config/models/session-role-resolver.js"
import { isModelTierReference } from "../../../../protocol/auth/model-tier-reference.js"
import type { RoleCaptureStore } from "../../../config/models/model-assignment-controller.js"
import type { RuntimeChatDefault } from "../../../../protocol/runtime/app-service-types.js"
import type { AuthProfileManager } from "../../../auth/auth-profile-manager.js"
import type { EligibilityPreparation } from "./eligibility-preparation.js"
import { captureAccountConnection } from "../../../agent-runtime/llm/routing/client-factory.js"
import type { CaptureSubscriptionAdmission, ProviderConnectionCapture } from "../../../agent-runtime/request/model-runtime-capture.js"
import type { AuthContext } from "../../../../infra/providers/auth/auth-context.js"
import { fastProviderPlan, type AdmittedFailoverPlan, type AccessProviderCandidate, type FailoverPlan } from "../../../../infra/providers/llm/access/access-provider.js"
import type { ProviderAvailabilityOwner, RequestAdmission } from "../../../agent-runtime/llm/routing/provider-availability-types.js"
import { requestAdmissionFromCaptures } from "../../../agent-runtime/llm/routing/request-admission.js"
import type { ModelSpeed } from "../../../../infra/providers/llm/models/model-speed.js"
import { servingCandidates, withRunsFast } from "../../../agent-runtime/llm/routing/serving-candidates.js"
import type { CapacityServingCheck, CapacityWaitLedger } from "../../../session/control/capacity-wait.js"

interface ModelAssignmentAdmissionDeps {
  readonly userDataRoot: string
  readonly projectRoot: string
  readonly stateDir: ProjectStateDir
  readonly manager: RoleCaptureStore & Pick<SessionManager, "read" | "createChat" | "commitWorkflow">
  readonly sessionStore: Pick<SessionStore, "get">
  readonly eventReader: AsyncEventStateReadSurface
  readonly eventWriter: AsyncEventWriter
  readonly availability: Pick<DefinitionAvailabilityOwner, "snapshot">
  readonly runtimeConfig: Pick<RuntimeConfigOwner, "snapshot" | "refresh">
  readonly resolveKey: KeyResolver
  readonly moduleSelection: FirstPartyModuleSnapshot
  readonly sessionAuthAdmission: SessionAuthAdmission<WorkflowDeps>
  readonly activeProfileId: () => string
  readonly prepareEligibility: (profileId: string) => Promise<void>
  readonly eligibilityState: (profileId: string) => RuntimeProviderModelEligibilityState
  readonly readAdmission: (scope: RuntimeModelAssignmentScope) => Promise<ModelAssignmentReadAdmission>
  /** Overrides the process-wide availability owner. Tests only. */
  readonly providerAvailability?: ProviderAvailabilityOwner
  /** The executor's capacity waits: a saved or removed setting ends them, so each waiting agent resolves its role
   *  again on the new setting (PI-MODEL-039). */
  readonly capacityWaits: Pick<CapacityWaitLedger, "recheck">
}

interface ModelAssignmentReadAdmission {
  readonly auth: AuthContext
  readonly profile: SessionAuthProfileSelection
  readonly modelAssignmentEligibility: RuntimeProviderModelEligibilityState
  readonly capture: Pick<ProviderConnectionCapture, "connection" | "providers" | "eligibility"> & {
    readonly allowTrainingRoutes: boolean
    /** Captures the allowance and paid-use state that a request on these candidates would be admitted with. */
    readonly requestAdmission: (candidates: readonly AccessProviderCandidate[]) => Promise<RequestAdmission>
  }
}

/** Resolves the durable profile without request initialization, then captures current exact-account selection inputs. */
export function createModelAssignmentReadAdmission(deps: {
  readonly userDataRoot: string
  readonly manager: Pick<SessionManager, "read" | "captureAuthProfileIfAbsent">
  readonly authProfiles: Pick<AuthProfileManager, "inspect">
  readonly materialize: SessionAuthProfileMaterializer
  readonly prepareEligibility: EligibilityPreparation
  readonly runtimeConfig: Pick<RuntimeConfigOwner, "snapshot">
  /** The profile of a workflow run, which its agents run on. */
  readonly workflows: Pick<WorkflowAuthOwner, "snapshot">
  /** Captures allowance and paid-use consent for one profile, as a request on its candidates would be admitted with. */
  readonly captureSubscriptionAdmission: (profileId: string, profileDirectory: string) => CaptureSubscriptionAdmission
}): ModelAssignmentAdmissionDeps["readAdmission"] {
  return async (scope) => {
    const profile = scope.kind === "defaults" ? resolveSessionAuthProfile({}, deps.authProfiles.inspect())
      : scope.kind === "workflow" ? await workflowAuthProfile(deps.workflows, scope.workflowId)
        : await ensureSessionAuthProfile({ ...deps, sessionId: scope.sessionId })
    const directory = authDir(deps.userDataRoot, profile.effectiveId)
    return deps.prepareEligibility.capture({ id: profile.effectiveId, directory }, (state, auth, composition) => {
      const providers = accessProviderRegistry(composition)
      const connection = captureAccountConnection(auth, directory, providers, profile.effectiveId)
      const settings = deps.runtimeConfig.snapshot().config.profiles[profile.effectiveId]
      return {
        auth,
        profile,
        modelAssignmentEligibility: state,
        capture: {
          providers,
          connection,
          eligibility: state.worker,
          allowTrainingRoutes: settings?.allow_training_routes ?? false,
          requestAdmission: async (candidates) => requestAdmissionFromCaptures(
            await deps.captureSubscriptionAdmission(profile.effectiveId, directory)(candidates, settings?.providers ?? {}),
            connection,
          ),
        },
      }
    }, undefined, "saved-only")
  }
}

export interface ChatDefaultRefreshOwner {
  current(): RuntimeChatDefault
  start(): void
  refresh(): Promise<void>
  dispose(): Promise<void>
}

/** Owns the resolved global chat assignment across asynchronous replacement.
 * A replacement remains invisible until its complete model and effort pair is
 * current, and an older completion can never replace a newer request. */
export function createChatDefaultRefreshOwner(options: {
  readonly initial: RuntimeChatDefault
  readonly resolve: () => Promise<RuntimeGlobalDefaultRolesResult>
  readonly publish: (value: RuntimeChatDefault) => void
  readonly onError: (error: unknown) => void
}): ChatDefaultRefreshOwner {
  let value = options.initial
  let started = false
  let dirty = false
  let closed = false
  let drain: Promise<void> | undefined
  const run = async (): Promise<void> => {
    while (dirty) {
      if (!started || closed) return
      dirty = false
      try {
        const result = await options.resolve()
        if (closed || dirty) continue
        const next: RuntimeChatDefault = result.chat && !isModelTierReference(result.chat.model)
          ? { kind: "model", ...result.chat }
          : { kind: "none" }
        if (!sameChatDefault(value, next)) {
          value = next
          options.publish(value)
        }
      } catch (error) {
        if (!closed && !dirty) options.onError(error)
      }
    }
  }
  const ensureDrain = (): Promise<void> => {
    if (!drain) {
      drain = run().finally(() => {
        drain = undefined
        if (started && dirty && !closed) void ensureDrain()
      })
    }
    return drain
  }
  const refresh = (): Promise<void> => {
    if (closed) return Promise.resolve()
    dirty = true
    return started ? ensureDrain() : Promise.resolve()
  }
  return {
    current: () => value,
    start() {
      if (closed || started) return
      started = true
      dirty = true
      void ensureDrain()
    },
    refresh,
    async dispose() {
      closed = true
      dirty = false
      await drain
    },
  }
}

type ModelAssignmentAdmission = {
  readonly profile: SessionAuthProfileSelection
  readonly auth?: AuthContext
  readonly selectedModelRoutes?: Pick<ReadonlyMap<string, SelectedModelRoute>, "get" | "keys">
  readonly modelAssignmentEligibility?: RuntimeProviderModelEligibilityState
}

export interface AdmittedModelAssignmentService extends RuntimeModelAssignmentService {
  /** Reads resolved session assignments and the automatic candidate order without constructing a client or sending a request. */
  loadSessionModelPlan(query: RuntimeSessionModelPlanQuery): Promise<RuntimeSessionModelPlanResult>
}

/** The admitted service that the auth runtime holds, with the check that capacity waits recheck. */
export interface ServingModelAssignmentService extends AdmittedModelAssignmentService {
  /** Whether `model` can serve the agent of `sessionId` now: a route of the session's current capture offers it and
   *  one of its candidates is ready or waits on a quota recheck, by the readiness rule of a request's walk. A request
   *  would also ask a rate-limited account or a provider in an outage, but that repeats what the agent waits out. */
  readonly servesNow: CapacityServingCheck
}

/** Binds model-assignment reads and writes to one admitted auth profile. */
export function createAdmittedModelAssignmentService(deps: ModelAssignmentAdmissionDeps): ServingModelAssignmentService {
  const admissionStorage = new AsyncLocalStorage<ModelAssignmentAdmission>()
  const currentAdmission = () => {
    const admission = admissionStorage.getStore()
    if (!admission) throw new Error("model assignment profile has not been admitted")
    return admission
  }
  const service = createRuntimeModelAssignmentService({
    roleCaptureStore: deps.manager,
    sessionStore: deps.sessionStore,
    projectRoot: deps.projectRoot,
    stateDir: deps.stateDir,
    eventStore: deps.eventReader,
    eventWriter: deps.eventWriter,
    availability: deps.availability,
    moduleSelection: deps.moduleSelection,
    config: () => deps.runtimeConfig.snapshot().config,
    refreshConfig: async () => (await deps.runtimeConfig.refresh()).config,
    admitCompoundWrite: () => {
      const restriction = modelScopeRestriction(false, currentAdmission().profile.effectiveId, deps.activeProfileId())
      if (restriction) throw new Error(restriction)
    },
    prepareModelEligibility: () => {
      const admission = currentAdmission()
      if (admission.modelAssignmentEligibility !== undefined) return Promise.resolve()
      return deps.prepareEligibility(admission.profile.effectiveId)
    },
    configDepsForScope: () => {
      const admission = currentAdmission()
      const profileId = admission.profile.effectiveId
      const state = admission.modelAssignmentEligibility ?? deps.eligibilityState(profileId)
      const ranks = new Map(accessProviderRegistry(deps.moduleSelection()).selection.definitions.map((definition) => [definition.id, definition.rank]))
      const catalogInfos = enabledModelInfos(state.enabledCandidates, (providerId) => ranks.get(providerId) ?? Number.MAX_SAFE_INTEGER)
      return {
        userDataRoot: deps.userDataRoot,
        authDirectory: () => authDir(deps.userDataRoot, profileId),
        authProfileId: () => profileId,
        resolveKey: deps.resolveKey,
        auth: admission.auth,
        moduleSelection: deps.moduleSelection,
        providerModelCatalogs: () => state.catalogs,
        providerModelEligibility: () => state.picker,
        // The enabled models are the picker's servable entries: the same
        // derivation a profile selection captures roles from, so defaults
        // never re-list the catalog or re-read credentials to learn them.
        get availableModels() {
          const available = enabledModelsFromEligibility(state.picker)
          return admission.selectedModelRoutes === undefined ? available : new Map([...available].map(([family, models]) => [
            family, new Set([...models].filter((model) => admission.selectedModelRoutes?.get(model)?.wireModelId !== undefined)),
          ]))
        },
        eligibilityRevision: state.revision,
        // The tier fallback prefers these inside each tier, as a request's role resolution does.
        includedModels: new Set([...state.enabledCandidates.values()].flatMap((entry) =>
          entry.candidate.spendMode === "included" && entry.configured && entry.currentConnection && entry.enabledOfferings !== null ? [...entry.enabledOfferings.keys()] : [])),
        modelInfos: admission.selectedModelRoutes === undefined
          ? catalogInfos
          : {
              keys: () => catalogInfos.keys(),
              get: (model: string) => {
                const route = admission.selectedModelRoutes?.get(model)
                return (route?.reason === undefined ? route?.metadata : undefined) ?? catalogInfos.get(model)
              },
            },
        selectedModelRoutes: admission.selectedModelRoutes,
        get config() { return deps.runtimeConfig.snapshot().config },
      }
    },
  })

  const admit = (scope: RuntimeModelAssignmentScope) =>
    scope.kind === "defaults" ? deps.sessionAuthAdmission.admitDefaults()
      : scope.kind === "workflow" ? deps.sessionAuthAdmission.admitWorkflow(scope.workflowId)
        : deps.sessionAuthAdmission.admit(scope.sessionId)

  const withAdmission = async <T>(scope: RuntimeModelAssignmentScope, operation: () => Promise<T>): Promise<T> =>
    admissionStorage.run(await admit(scope), operation)

  /** Runs `operation` under one read admission. With `serving`, every model's route also states which provider
   *  would serve at each speed, from one readiness snapshot for all the models. */
  const withReadAdmission = async <T>(scope: RuntimeModelAssignmentScope, operation: (admission: ModelAssignmentReadAdmission) => Promise<T>, serving = false): Promise<T> => {
    const admission = await deps.readAdmission(scope)
    const { capture, modelAssignmentEligibility: state } = admission
    const canonicalModels = new Set<string>()
    for (const candidate of state.enabledCandidates.values()) {
      if (!candidate.configured || !candidate.currentConnection || candidate.enabledOfferings === null) continue
      for (const model of candidate.enabledOfferings.keys()) canonicalModels.add(model)
    }
    const plans = new Map<string, FailoverPlan>()
    const planFor = (model: string): FailoverPlan => {
      const existing = plans.get(model)
      if (existing) return existing
      const plan = planIn(capture)(model)
      plans.set(model, plan)
      return plan
    }
    const servingNow = serving
      ? await servingCandidates(capture, [...canonicalModels].map(planFor).filter((plan) => plan.kind === "admitted"), deps.providerAvailability)
      : undefined
    const providersFor = (plan: AdmittedFailoverPlan, servingId: string | undefined) =>
      [...new Set(plan.candidates.map((candidate) => candidate.providerId))].map((providerId) => ({
        name: capture.providers.selection.displayName(providerId),
        shortName: capture.providers.selection.shortName(providerId),
        serving: servingId === providerId,
      }))
    const routes = new Map<string, SelectedModelRoute>()
    const selectedModelRoutes = {
      keys: () => canonicalModels.keys(),
      get(model: string): SelectedModelRoute | undefined {
        if (!canonicalModels.has(model)) return undefined
        const existing = routes.get(model)
        if (existing) return existing
        const plan = planFor(model)
        if (plan.kind === "admitted") {
          const winner = servingNow?.get(plan.model)
          const selected = plan.candidateAttributions[0]
          if (selected !== undefined) {
            const fastPlan = fastProviderPlan(plan)
            const fast = (winner?.fastAttribution ?? fastPlan?.candidateAttributions[0])?.resolvedModelMetadata?.fast
            const providerHint = capture.providers.selection.catalogId(selected.candidate.providerId) ?? plan.family
            routes.set(model, Object.freeze({
              wireModelId: selected.wireModelId,
              providerId: selected.candidate.providerId,
              dataUse: selected.dataUse,
              providerHint,
              providers: providersFor(plan, winner?.attribution.candidate.providerId),
              ...(fastPlan === undefined ? {} : { fastProviders: providersFor(fastPlan, winner?.fastAttribution?.candidate.providerId) }),
              ...(selected.resolvedModelMetadata === undefined ? {} : { metadata: selected.resolvedModelMetadata }),
              ...(winner?.attribution.resolvedModelMetadata === undefined ? {} : { servingMetadata: winner.attribution.resolvedModelMetadata }),
              ...(fast === undefined ? {} : { fast }),
            }))
          }
          return routes.get(model)
        }
        routes.set(model, Object.freeze({
          reason: hasOnlyContributorRoutes(state, model)
            ? TRAINING_ROUTES_REQUIRED
            : plan.reason,
        }))
        return routes.get(model)
      },
    }
    return admissionStorage.run({
      ...admission,
      selectedModelRoutes,
      modelAssignmentEligibility: state,
    }, () => operation(admission))
  }

  const planIn = (capture: ModelAssignmentReadAdmission["capture"]) => (model: string): FailoverPlan =>
    capture.providers.selection.plan(model, capture.connection, capture.eligibility, capture.allowTrainingRoutes)
  const marked = <Seat extends { readonly model: string; readonly speed?: ModelSpeed }>(seats: readonly Seat[], { capture }: ModelAssignmentReadAdmission) =>
    withRunsFast(seats, planIn(capture))

  const writeScope = (scope: RuntimeModelAssignmentWriteScope): RuntimeModelAssignmentScope =>
    scope.kind === "defaults-and-session" ? { kind: "session", sessionId: scope.sessionId } : scope

  return {
    async loadSessionModelPlan(query) {
      const scope = { kind: "session", sessionId: query.sessionId } as const
      return withReadAdmission(scope, async (admission) => {
        const { profile, capture } = admission
        const assignments = marked(await service.loadAssignments({ scope, slots: query.slots }), admission)
        const plans = [...new Set(assignments.map((row) => canonicalModelId(row.model)))].map((model): RuntimeSessionModelPlanResult["plans"][number] => {
          const plan = planIn(capture)(model)
          if (plan.kind === "unavailable") return { kind: "unavailable", model, reason: plan.reason, missing: plan.missing }
          return {
            kind: "available", model,
            candidates: plan.candidateAttributions.map(({ candidate, wireModelId }) => candidate.kind === "subscription"
              ? { kind: candidate.kind, providerId: candidate.providerId, instanceId: candidate.instanceId, spendMode: candidate.spendMode, wireModelId }
              : { kind: candidate.kind, providerId: candidate.providerId, spendMode: candidate.spendMode, wireModelId }),
          }
        })
        return { sessionId: query.sessionId, profile, assignments: assignments.map(({ configured: _configured, ...row }) => row), plans }
      })
    },
    loadAssignments: (query) => withReadAdmission(query.scope, async (admission) => marked(await service.loadAssignments(query), admission)),
    listModelOptions: (query) => withReadAdmission(query.scope, () => service.listModelOptions(query), true),
    listEffortOptions: (query) => withReadAdmission(query.scope, () => service.listEffortOptions(query)),
    // A saved choice is kept even when it cannot serve, so the result says
    // so: the seat read again under the same capture that a request of the
    // serving scope resolves through (PI-MODEL-045).
    async saveEffort(command) {
      const scope = writeScope(command.scope)
      const saved = await withAdmission(scope, () => service.saveEffort(command))
      deps.capacityWaits.recheck()
      const serving = await withReadAdmission(scope, async ({ capture }) => {
        const [row] = await service.loadAssignments({ scope, slots: [command.slot] })
        return servingWarning(saved.label, row ?? command.model ?? null, (model) => planIn(capture)(model).kind !== "unavailable")
      })
      const warning = [saved.warning, serving].filter((text) => text !== undefined).join(" ")
      return warning === "" ? saved : { ...saved, warning }
    },
    async resetDefaults(command) {
      const scope = writeScope(command.scope)
      const reset = await withAdmission(scope, () => service.resetDefaults(command))
      deps.capacityWaits.recheck()
      return { ...reset, rows: await withReadAdmission(scope, async (admission) => marked(reset.rows, admission)) }
    },
    async toggleSpeed(sessionId, slot) {
      const speed = await withAdmission({ kind: "session", sessionId }, () => service.toggleSpeed(sessionId, slot))
      deps.capacityWaits.recheck()
      return speed
    },
    async servesNow(sessionId, model, speed) {
      const admission = await deps.readAdmission({ kind: "session", sessionId })
      const plan = planIn(admission.capture)(model)
      if (plan.kind === "unavailable") return false
      const requested = speed === "fast" ? fastProviderPlan(plan) ?? plan : plan
      return (await servingCandidates(admission.capture, [requested], deps.providerAvailability)).get(plan.model)?.untroubled === true
    },
    globalDefaultRoles: () => withReadAdmission({ kind: "defaults" }, async (admission) => {
      const { chat } = await service.globalDefaultRoles()
      const [marking] = marked(chat === undefined ? [] : [chat], admission)
      return marking === undefined ? {} : { chat: marking }
    }),
    modelRoles: () => service.modelRoles(),
  }
}

/** Undefined when the seat's model has a route that `serves`. Otherwise it names the model and says that each agent
 *  that uses it waits, or, for a background role that yields its unreachable saved model (PI-MODEL-019), what serves
 *  until it can. `seat` is the seat read again, else the saved model when no model can serve at all, else null. */
function servingWarning(label: string, seat: ModelAssignmentRow | string | null, serves: (model: string) => boolean): string | undefined {
  if (seat === null) return `Saved ${label}, but no model can serve now.`
  const waits = (model: string) => `Saved ${label}, but ${model} cannot serve now. Agents that use it wait until it can.`
  if (typeof seat === "string") return waits(seat)
  if (seat.savedModel !== undefined) return `Saved ${label}, but ${seat.savedModel} cannot serve now. ${seat.model}${seat.effort === undefined ? "" : ` at ${seat.effort} effort`} serves until it can.`
  return serves(canonicalModelId(seat.model)) ? undefined : waits(seat.model)
}

function sameChatDefault(left: RuntimeChatDefault, right: RuntimeChatDefault): boolean {
  return left.kind === right.kind
    && (left.kind !== "model" || (right.kind === "model" && left.model === right.model && left.effort === right.effort && left.speed === right.speed && left.runsFast === right.runsFast))
}

function hasOnlyContributorRoutes(state: RuntimeProviderModelEligibilityState, model: string): boolean {
  let contributor = false
  for (const candidate of state.enabledCandidates.values()) {
    if (!candidate.configured || !candidate.currentConnection) continue
    const offerings = candidate.enabledOfferings?.get(model)
    if (offerings?.some(({ dataUse }) => dataUse === "standard")) return false
    if (offerings?.some(({ dataUse }) => dataUse === "contributor")) contributor = true
  }
  return contributor
}
