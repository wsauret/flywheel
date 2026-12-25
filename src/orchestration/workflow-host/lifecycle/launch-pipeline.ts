import { canonicalDirectory, resolveExecutionDirectoryInput } from "../../../infra/platform/files/directory-authorities.js"
import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { recordBackgroundFailure } from "../../../infra/diagnostics/operation-log.js"
import type { PublishedWorkflowLaunch } from "../../agent-runtime/tools/definitions/workflow-tool.js"
import type { WorkflowPublication } from "../../session/control/children/child-session-publication.js"
import { WorkflowParentRefusal } from "../../session/control/children/publication-refusals.js"
import { workflowRunReader, workflowRunWriter, type FirstPartyModuleComposition } from "../../module-contract/module-catalog.js"
import { executionCwdFromSession, requireSessionExecutionCwd } from "../../session/metadata/session-execution-directory.js"
import type { ProjectDirectories } from "../../../infra/platform/files/directory-authorities.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import type { CapabilityGrant, ModulePolicy } from "../../config/policy/module-policy.js"
import type { SessionManager } from "../../session/manager.js"
import type { SessionAuthAdmission } from "../../auth/session-auth-profile.js"
import type { buildWorkflowDefinitionLineageFacts } from "./definition-lineage.js"
import { bindWorkflowDepsToSession, type AdmittedWorkflowDeps, type WorkflowDeps } from "../../agent-runtime/runner/workflow-deps.js"
import { WorkflowStartClosed, type WorkflowHosts, type WorkflowStartOptions } from "../host-collection.js"
import type { WorkflowLaunchLifecycle } from "./launch-lifecycle.js"
import type { ModelWorkflowLaunchOrigin, ModelWorkflowLaunchRequest } from "./launch-origin.js"
import type { WorkflowLaunchRefusal } from "../../agent-runtime/tools/definitions/workflow-launch.js"
import { prepareWorkflowLaunch, publishWorkflow, WorkflowInputRejectedError } from "./publish.js"
import { stageStoredAttachments } from "../../../infra/substrate/stored-images.js"
import type { WorkflowCapabilityBoundary } from "../../../workflows/run/run-facts.js"
import {
  launchCapabilityBoundary,
  workflowCapabilityAccess,
  type ResolvedWorkflowDefinition,
  type WorkflowAdmission,
  type WorkflowDefinitionResolution,
  type WorkflowDefinitionResolver,
} from "./workflow-admission.js"
import { describeDefinitionRefusal, launchStructureRefusal, launchWarningLines, loadPathWorkflow, WORKFLOW_FILE_RECOVERY, workflowFileName, type PathWorkflowLaunch } from "./path-workflow.js"
import type { WorkflowLaunchApprovalSource } from "../../session/agent-input/agent-input-facts.js"
import { resolveSessionDir } from "../../../infra/platform/files/paths.js"
import { WorkflowStructureRejectedError } from "../../../workflows/vm/graph/structural-admission.js"
import type { WorkflowDefinition } from "../../../workflows/schema/workflow-schema.js"
import { readInheritedCheckpointIntent } from "../../session/conversation-records/conversation-checkpoint.js"

const log = Log.create({ service: "workflow-controller" })

type Admitted = Extract<WorkflowAdmission, { readonly ok: true }>

/** Admission of one operation over the definition its resolver finds, for a run that a person reads or, when
 *  `unattended`, one that no person reads. */
export type AdmitWorkflowOperation = <R extends ResolvedWorkflowDefinition>(operation: string, resolve: WorkflowDefinitionResolver<R>, unattended: boolean) => Promise<WorkflowAdmission<R>>

/** What a model launch's source resolves to. A workflow file adds what its
 *  pipeline found, which the call's result reports. */
interface ModelLaunchDefinition extends ResolvedWorkflowDefinition {
  readonly launchedFile: PathWorkflowLaunch
}

/** What one model launch admits: the operation the refusal names, and the
 *  resolver of its definition. */
interface ModelLaunchSource {
  readonly operation: string
  readonly resolve: WorkflowDefinitionResolver<ModelLaunchDefinition>
}

/** A model launch's live run: its tool call follows `done`, and `terminate`
 *  is the launch's one Stop (`WorkflowLaunchHost.stopLaunch`). */
export type StartWorkflowResult = PublishedWorkflowLaunch & { readonly parentSessionId: string }

/** A launch whose admission, directory, auth admission, and definition
 *  preparation passed: everything publication and start read. */
interface PreparedLaunch {
  /** The definition admission resolved; the child runs this object. */
  readonly workflow: WorkflowDefinition
  readonly workflowDeps: AdmittedWorkflowDeps
  /** The launching agent's boundary, which `workflowDeps` holds and the run's
   *  registration records for every later start of the run. */
  readonly capabilityBoundary: WorkflowCapabilityBoundary | undefined
  readonly prepared: Awaited<ReturnType<typeof prepareWorkflowLaunch>>
  /** The id the child publishes under. Preparation allocates it, so the
   *  launch images are written to the child's session content tree before the
   *  seed fact that references them. */
  readonly workflowId: string
  /** The child's directory: the one the launch named, else the launching
   *  chat's current directory. */
  readonly executionCwd: string
  readonly workflowName: string
}

/** Why a launch cannot start, as the reason kind its decision records and
 *  the refusal its caller reads. */
interface LaunchRefusal extends WorkflowLaunchRefusal {
  readonly reasonKind: "admission" | "definition" | "origin" | "directory" | "input" | "config" | "parent" | "publication"
}

type Preparation = { readonly ok: true; readonly launch: PreparedLaunch } | ({ readonly ok: false } & LaunchRefusal)

/** The model path's own evidence: the ASK approval of its tool call.
 *  `inspect` reads it before preparation and `claim` consumes it after, so a
 *  preparation failure leaves the approval reusable. Each checks the approval
 *  against `source`, the binding of what admission resolved, and answers the
 *  refusal, or undefined when the launch may proceed. */
interface ModelLaunchApproval {
  inspect(source: WorkflowLaunchApprovalSource): Promise<WorkflowLaunchRefusal | undefined>
  claim(source: WorkflowLaunchApprovalSource): Promise<WorkflowLaunchRefusal | undefined>
}

/** What the launch pipeline reads of the workflow host's composition. */
export interface WorkflowLaunchPipelineDeps extends Pick<ProjectDirectories, "projectRoot"> {
  workflowHosts: WorkflowHosts
  manager: SessionManager
  /** Admission boundary of every new launch and resume. Read under the config
   *  ownership lock, so a launch is ordered against every settings write. */
  capabilities: Pick<ModulePolicy, "admit" | "state">
  /** The modules an admitted launch or resume composes in this host. The host
   *  composes its own runtime with this same rule, so every worker of a
   *  workflow composes exactly the modules its host composes. */
  composeModules: (grant: CapabilityGrant) => FirstPartyModuleComposition
  /** Sole profile-bound runtime authority shared with chat and subagents. */
  authAdmission: SessionAuthAdmission<WorkflowDeps>
  buildDefinitionLineageFacts?: typeof buildWorkflowDefinitionLineageFacts
  eventReader: AsyncEventStateReadSurface
  projectionReader: AsyncEventStateReadSurface
  eventWriter: AsyncEventWriter
}

interface WorkflowLaunchPipeline {
  /** A model's workflow tool call: its committed call is the evidence, so the
   *  launch publishes under it and starts the child before it answers. */
  launchModel(request: ModelWorkflowLaunchRequest, approval: ModelLaunchApproval): Promise<StartWorkflowResult | WorkflowLaunchRefusal>
}

/** The one launch pipeline (ARCH-WORKFLOWS-017). Admission, directory resolution, auth
 *  admission, definition preparation, publication, dispatch, and the
 *  start-failure policy apply to every workflow file. */
export function createWorkflowLaunchPipeline(
  deps: WorkflowLaunchPipelineDeps,
  lifecycle: WorkflowLaunchLifecycle,
  admit: AdmitWorkflowOperation,
): WorkflowLaunchPipeline {
  const { manager, workflowHosts, projectRoot, projectionReader } = deps
  const runs = workflowRunReader(projectionReader)
  const settings = workflowRunWriter(projectionReader, (input) => manager.commitWorkflow(input))
  /** Prepare one launch of the definition admission resolved. The launch names
   *  `file`, so a refusal of its flow or of its input contract is located in
   *  the file and tells the author how to repair it. */
  async function prepare(intent: Pick<ModelWorkflowLaunchRequest, "description" | "launchCwd" | "input" | "attachments">, origin: ModelWorkflowLaunchOrigin, admission: Admitted, file: PathWorkflowLaunch): Promise<Preparation> {
    const { chatSessionId: parentSessionId, conversationId: parentConversationId } = origin
    const { workflow } = admission
    const definitionRevision = admission.availability.definitionRevision
    // A workflow's cwd is a per-agent value that never joins the chat tree's
    // shared agent host key: it travels in the agent file (`.meta.json` cwd),
    // so agents in different directories share one Claude engine process. A
    // new per-agent launch value starts another process, so it belongs in
    // HOST_SPLIT_EXCEPTIONS (provider-claude-agent-sdk/agent-host/host-registry.ts)
    // with its reason.
    // A workflow starts in the launching chat's current directory, which a
    // move changes (ARCH-DIRECTORIES-008), and a relative `cwd` resolves
    // from it.
    let executionCwd: string
    try {
      const parentExecutionCwd = await requireSessionExecutionCwd(manager, parentSessionId, projectRoot, projectionReader)
      executionCwd = intent.launchCwd === undefined
        ? parentExecutionCwd
        : canonicalDirectory(resolveExecutionDirectoryInput(parentExecutionCwd, intent.launchCwd), "workflow execution directory")
    } catch (error) {
      return { ok: false, reasonKind: "directory", error: `Workflow directory error: ${errorMessage(error)}` }
    }
    try {
      const auth = await deps.authAdmission.admit(parentSessionId)
      // The admitted set narrows only what the workflow's agents may call: they
      // advertise the tools of their chat tree's module capture (SharedTree in
      // agent-runtime/request/shared-tree.ts), because advertising another set would
      // start another Claude engine process for the tree.
      const moduleSelection = deps.composeModules(admission.grant)
      const capabilityBoundary = launchCapabilityBoundary(origin.capabilityAccess)
      const workflowDeps: AdmittedWorkflowDeps = {
        ...auth.workflowDeps,
        capabilityAccess: workflowCapabilityAccess(deps.capabilities, admission.grant, capabilityBoundary),
        moduleSelection: () => moduleSelection,
        definitionRevision,
      }
      const workflowId = manager.allocateId()
      const attachments = intent.attachments?.length ? await stageStoredAttachments(deps.eventWriter, workflowId, intent.attachments) : undefined
      const prepared = await prepareWorkflowLaunch({
        workflow,
        description: intent.description,
        inheritedIntent: await readInheritedCheckpointIntent(projectionReader, parentSessionId, parentConversationId),
        ...(origin.personWords === undefined ? {} : { personWords: origin.personWords }),
        deps: workflowDeps,
        authProfileId: auth.profile.persistedId,
        projectRoot,
        definitionRevision,
        ...(intent.input === undefined ? {} : { input: intent.input }),
        ...(attachments === undefined ? {} : { attachments }),
        verification: file.verification.result,
        warnings: launchWarningLines(file),
        buildDefinitionLineageFacts: deps.buildDefinitionLineageFacts,
      })
      return { ok: true, launch: { workflow, workflowDeps, capabilityBoundary, prepared, workflowId, executionCwd, workflowName: workflow.name } }
    } catch (error) {
      if (error instanceof WorkflowInputRejectedError) return { ok: false, reasonKind: "input", error: error.message, recovery: WORKFLOW_FILE_RECOVERY }
      if (error instanceof WorkflowStructureRejectedError) {
        const refusal = launchStructureRefusal(file, error)
        return { ok: false, reasonKind: "definition", ...describeDefinitionRefusal(`The workflow file ${file.shown} cannot launch: `, refusal), recovery: WORKFLOW_FILE_RECOVERY }
      }
      log.warn("workflow launch config error", { workflowDefinitionId: workflow.id, error: errorMessage(error), errorDetail: errorDetail(error) })
      return { ok: false, reasonKind: "config", error: `Config error: ${errorMessage(error)}` }
    }
  }

  /** One decision record per launch decision: ids and kinds only (F099). */
  function decide(decision: "refused" | "committed" | "start-failed" | "start-closed", fields: {
    readonly childSessionId?: string
    readonly parentSessionId?: string
    readonly workflowDefinitionId?: string
    readonly source?: WorkflowLaunchApprovalSource["kind"]
    readonly origin: string
    readonly reasonKind?: string
  }): void {
    log.info("workflow launch decision", { decision, ...fields })
  }

  function refuse(refusal: LaunchRefusal, fields: Parameters<typeof decide>[1]): WorkflowLaunchRefusal {
    decide("refused", { ...fields, reasonKind: refusal.reasonKind })
    return { error: refusal.error, ...(refusal.problems === undefined ? {} : { problems: refusal.problems }), ...(refusal.recovery === undefined ? {} : { recovery: refusal.recovery }) }
  }

  async function prepareChild(sessionId: string, description: string, launch: PreparedLaunch): Promise<WorkflowStartOptions> {
    const run = await runs.read(sessionId)
    if (!run) throw new Error(`Workflow not found: ${sessionId}`)
    const executionCwd = executionCwdFromSession(run, sessionId, projectRoot)
    await deps.authAdmission.admitWorkflow(sessionId)
    return {
      sessionId,
      workflow: launch.workflow,
      startMode: "launch",
      description,
      executionCwd,
      projectRoot,
      manager,
      workflowDeps: bindWorkflowDepsToSession(launch.workflowDeps, {
        capture: async () => (await deps.authAdmission.admitWorkflow(sessionId)).workflowDeps,
        current: () => deps.authAdmission.currentWorkflow(sessionId).workflowDeps,
      }),
      onSessionName: (labels) => {
        void settings.update(sessionId, (current) => ({ ...current, ...labels, name: labels.label }), "generated")
          .catch((error: unknown) => recordBackgroundFailure(log, "record generated workflow name", { workflowId: sessionId }, error))
      },
      onCoreCompleted: lifecycle.notifyOriginCoreCompleted,
      onInterruptionChanged: lifecycle.notifyInterruption,
      onRunnerDone: lifecycle.handleRunnerDone,
      onRunnerError: lifecycle.handleRunnerError,
    }
  }

  /** The resolver of one model launch's source. A workflow file resolves
   *  through the path pipeline in the launching chat's session directory,
   *  within that chat's tools and personas. */
  function modelSource(request: ModelWorkflowLaunchRequest): ModelLaunchSource {
    const { source, origin } = request
    const sessionDir = resolveSessionDir(origin.chatSessionId, projectRoot)
    return {
      operation: `the workflow file ${workflowFileName(source.path, sessionDir)}`,
      resolve: async (revision): Promise<WorkflowDefinitionResolution<ModelLaunchDefinition>> => {
        const loaded = await loadPathWorkflow({
          path: source.path,
          ...(request.savedContent === undefined ? {} : { savedContent: request.savedContent }),
          sessionDir,
          revision,
          authority: origin.authority,
        })
        return loaded.ok ? { ok: true, workflow: loaded.workflow, launchedFile: loaded } : loaded
      },
    }
  }

  async function launchModel(request: ModelWorkflowLaunchRequest, approval: ModelLaunchApproval): Promise<StartWorkflowResult | WorkflowLaunchRefusal> {
    const { origin } = request
    const parentSessionId = origin.chatSessionId
    const parent = await manager.read(parentSessionId)
    if (parent?.kind !== "chat" || parent.conversationId !== origin.conversationId) {
      return refuse({ reasonKind: "origin", error: `Workflow parent ${parentSessionId} is not the host-attested chat conversation` }, { parentSessionId, origin: origin.kind })
    }
    const requested = modelSource(request)
    const admission = await admit(requested.operation, requested.resolve, origin.capabilityAccess?.unattended === true)
    if (!admission.ok) {
      // A workflow file's refusal tells the agent how to repair the file.
      const recovery = admission.recovery === undefined ? {} : { recovery: admission.recovery }
      return refuse(admission.diagnostics
        ? { reasonKind: "definition", ...describeDefinitionRefusal("", admission), ...recovery }
        : { reasonKind: "admission", error: admission.reason, ...recovery }, { parentSessionId, source: request.source.kind, origin: origin.kind })
    }
    const { launchedFile } = admission
    const fields = { parentSessionId, workflowDefinitionId: admission.workflow.id, source: request.source.kind, origin: origin.kind }
    const approvalSource: WorkflowLaunchApprovalSource = { kind: "path", path: launchedFile.file, definitionSha256: launchedFile.definitionSha256 }
    const unapproved = await approval.inspect(approvalSource)
    if (unapproved) return refuse({ reasonKind: "origin", ...unapproved }, fields)
    const preparation = await prepare(request, origin, admission, launchedFile)
    if (!preparation.ok) return refuse(preparation, fields)
    const unclaimed = await approval.claim(approvalSource)
    if (unclaimed) return refuse({ reasonKind: "origin", ...unclaimed }, fields)
    const { launch } = preparation
    const childSessionId = launch.workflowId
    const committed = { ...fields, childSessionId }
    let published = false
    let tracked: Awaited<ReturnType<WorkflowLaunchLifecycle["track"]>> | undefined
    const publish = async (host?: WorkflowPublication["host"]) => {
      await publishWorkflow({
        manager,
        workflowId: childSessionId,
        ...(host === undefined ? {} : { host }),
        prepared: launch.prepared,
        launchedFrom: { parentSessionId, conversationId: origin.conversationId, workflowDefinitionId: launch.workflow.id, description: request.description, toolUseId: origin.toolUseId },
        ...(launch.capabilityBoundary ? { capabilityBoundary: launch.capabilityBoundary } : {}),
        ...(request.summary !== undefined ? { summary: request.summary } : {}),
        executionCwd: launch.executionCwd,
      })
      published = true
      decide("committed", committed)
    }
    const prepareStart = async () => {
      tracked = await lifecycle.track(childSessionId, launch.workflowName, "new")
      return prepareChild(childSessionId, request.description, launch)
    }
    try {
      if (workflowHosts.startServedLaunch) {
        await workflowHosts.startServedLaunch(childSessionId, () => publish("fresh-served"), prepareStart)
      } else {
        await publish()
        await workflowHosts.start(await prepareStart())
      }
    } catch (error) {
      if (!published) {
        if (error instanceof WorkflowParentRefusal) return refuse({ reasonKind: "parent", error: error.message }, fields)
        log.warn("workflow publish error", { workflowDefinitionId: launch.workflow.id, error: errorMessage(error), errorDetail: errorDetail(error) })
        return refuse({ reasonKind: "publication", error: `Workflow publish error: ${errorMessage(error)}` }, fields)
      }
      if (error instanceof WorkflowStartClosed && error.by !== "runtime") {
        decide("start-closed", { ...committed, reasonKind: error.by })
      } else {
        if (!tracked) throw error
        decide("start-failed", committed)
        // Reconciliation waits for the parent's writer, which can be waiting on this launch.
        void lifecycle.handleStartFailure(childSessionId, error).catch((failure: unknown) => {
          recordBackgroundFailure(log, "settle workflow start failure", { sessionId: childSessionId }, failure)
        })
      }
    }
    if (!tracked) throw new Error(`Workflow launch has no parent tracking: ${childSessionId}`)
    return {
      workflowId: childSessionId,
      parentSessionId,
      stepModels: launch.prepared.stepModels,
      ...tracked,
      workflowFile: {
          path: launchedFile.file,
          definitionSha256: launchedFile.definitionSha256,
          verification: launchedFile.verification.result,
          verificationUncertainties: [...new Set(launchedFile.verification.uncertainties.map(({ name }) => name))],
          worstCaseAttempts: launch.prepared.worstCaseAttempts,
          warnings: launchWarningLines(launchedFile),
      },
    }
  }

  return { launchModel }
}


