import { join } from "node:path"
import { mkdir } from "node:fs/promises"
import type { InFlightWrite } from "../../../infra/substrate/store/event-store-types.js"
import { moduleRuntimeHandle } from "../../../infra/definitions/modules/module-runtime.js"
import { resolveSessionDir, sessionScratchDir } from "../../../infra/platform/files/paths.js"
import type { SkillRegistryRevision } from "../../../workflows/skills/skill-schema.js"
import type { ModuleRuntimeServices } from "../../agent-runtime/request/module-services/module-runtime-services.js"
import { installedChildSessionHistory } from "../../session/control/module-session-operations.js"
import { createSingleSessionMetadataProjection } from "../../session/metadata/session-metadata-projection.js"
import { createInitExperimentTool } from "./tools/init-experiment.js"
import { createLogExperimentTool } from "./tools/log-experiment.js"
import { createRunExperimentTool } from "./tools/run-experiment.js"
import type { ExternalSkillChildGrant } from "../../agent-runtime/tools/definitions/skill.js"
import type { ExperimentGuardSnapshot, RuntimeTool } from "../../agent-runtime/tools/types.js"
import { EXPERIMENT_CHARTER_PATH, experimentFilesAreCommitted } from "./charter.js"
import type { ExperimentFact } from "./state/facts.js"
import { createFinalizeChildGrant, overrideAudit, type ExperimentAudits, type ExperimentFinalizations } from "./finalize-child-run.js"
import { captureExperimentTree, keepExperimentChanges, readExperimentHead, revertExperimentChanges } from "./git/git-operations.js"
import { createExperimentGitSettlement } from "./git/git-settlement.js"
import { measureExperimentBaseline } from "./measurement/baseline.js"
import { createExperimentOperation, type ExperimentOperation } from "./operation-owner.js"
import { validateExperimentWorktree } from "./git/git-worktree.js"
import { createExperimentProjection, type ExperimentSnapshot } from "./state/projection.js"

/** The charter policy with the projection's guard revision: a holder of the
 *  policy, of the tool omissions it gives, or of the experiment prompt fragment
 *  reads them again only when the revision changed. */
interface ExperimentGuard extends ExperimentGuardSnapshot {
  readonly revision: number
}

/** The experiment loop of one runner: the three loop tools, the operation
 *  owner, the finalizer grant, and the live charter policy, all
 *  reading the session's one held experiment projection. */
export interface ExperimentsRuntime {
  readonly tools: {
    readonly initExperiment: RuntimeTool
    readonly runExperiment: RuntimeTool
    readonly logExperiment: RuntimeTool
  }
  readonly operation: ExperimentOperation
  /** The grant is a factory over the request's admitted skill revision so the
   *  finalizer and optimizer bytes come from the same revision the skill tool loads
   *  from. It is the fallback child grant: an attempt-bounded workflow grant
   *  takes precedence when the request carries one. */
  readonly finalizeGrant: (revision: SkillRegistryRevision) => ExternalSkillChildGrant
  /** The person's override of the findings that stand on the newest finalize
   *  audit; only the `/experiment override` command calls it. */
  readonly overrideAudit: () => ReturnType<typeof overrideAudit>
  /** Live charter policy. The exposure gate omits tools it forbids and the
   *  execution gate vetoes calls against it. */
  readonly guard: () => Promise<ExperimentGuard | undefined>
  readonly snapshot: () => Promise<ExperimentSnapshot | undefined>
}

export const experimentsRuntime = moduleRuntimeHandle<ExperimentsRuntime>("experiments")

/** The chat and its agent read the same policy, even before the first model request. */
export function experimentGuard(current: ExperimentSnapshot | undefined, executionCwd: string): ExperimentGuard | undefined {
  if (!current) return undefined
  return {
    active: current.mode.active,
    initialized: current.configuration !== null,
    workDir: current.mode.workDir ?? executionCwd,
    protectedPaths: current.protectedPaths,
    sealedPaths: current.sealedPaths,
    revision: current.guardRevision,
  }
}

/** Builds the loop for the interactive chat runner alone. Every loop step and
 *  Git settlement runs a command through the owned launcher and records
 *  through the session's durable writer, so a runner without either has no
 *  loop; a worker or subagent never has one, because the loop belongs to the
 *  session the user drives. */
export function createExperimentsRuntime(services: ModuleRuntimeServices): ExperimentsRuntime | undefined {
  const { runOwnedCommand, sessionId, projectRoot, stateDir, projectionReader, sessionEventWriter } = services
  // The chat can move (ARCH-DIRECTORIES-027), so every use reads its current directory.
  const currentDirectory = () => services.executionCwd
  if (services.purpose.kind !== "interactive-chat" || !runOwnedCommand || !sessionId || !projectionReader || !sessionEventWriter) return undefined
  const putInFlight = sessionEventWriter.putInFlight
  if (!putInFlight) return undefined
  const writer = sessionEventWriter
  const projection = createExperimentProjection(projectionReader, sessionId)
  const record = (fact: ExperimentFact, inFlight?: readonly InFlightWrite[]) => writer.record(fact, undefined, inFlight)
  const operation = createExperimentOperation({
    listInFlight: (kinds) => projectionReader.readInFlight(sessionId, kinds),
    putInFlight: (kind, key, payload) => putInFlight(kind, key, payload),
    dropInFlight: (kind, key) => writer.dropInFlight(kind, key),
    record,
  })
  const scratchDir = sessionScratchDir(resolveSessionDir(sessionId, stateDir))
  const settlement = createExperimentGitSettlement({
    record,
    transaction: (publish) => writer.transaction(publish),
    keep: ({ cwd, description, result, measuredTree }) => keepExperimentChanges({ cwd, scratchDir, description, result, measuredTree, run: runOwnedCommand }),
    revert: (cwd) => revertExperimentChanges({ cwd, run: runOwnedCommand }),
    head: (cwd) => readExperimentHead(cwd, runOwnedCommand),
  })
  const snapshot = (): Promise<ExperimentSnapshot | undefined> => projection.replay()
  const audits: ExperimentAudits = new Map()
  const finalizations: ExperimentFinalizations = new Map()
  const guard = async () => experimentGuard(await snapshot(), currentDirectory())
  return {
    operation,
    tools: {
      initExperiment: createInitExperimentTool({
        snapshot: async () => (await snapshot()) ?? {
          mode: { active: false, workDir: null },
          pendingWorktree: null,
          configuration: null,
          segments: [],
          runs: [],
        },
        readCharter: (directory) => Bun.file(join(directory, EXPERIMENT_CHARTER_PATH)).text(),
        validateWorktree: (input) => validateExperimentWorktree({ ...input, run: runOwnedCommand }),
        filesAreCommitted: (workDir) => experimentFilesAreCommitted(workDir, runOwnedCommand),
        measureBaseline: (input) => measureExperimentBaseline({ ...input, platform: process.platform, run: runOwnedCommand }),
        // One commit, so a segment never exists without its measured baseline,
        // mode never turns on in a created worktree without its segment, and the
        // operation's hold retires with them.
        record: (facts, inFlight) => writer.transaction(() => {
          for (const [index, fact] of facts.entries()) void writer.record(fact, undefined, index === facts.length - 1 ? inFlight : undefined)
        }),
        operation,
      }),
      runExperiment: createRunExperimentTool({
        replay: snapshot,
        operation,
        run: runOwnedCommand,
        platform: process.platform,
        scratchDir,
        prepareScratch: async () => { await mkdir(scratchDir, { recursive: true }) },
        record: async (fact) => {
          if (!(await writer.record(fact))) throw new Error("Experiment proxy value could not be recorded.")
        },
      }),
      logExperiment: createLogExperimentTool({
        replay: snapshot,
        operation,
        captureTree: (cwd) => captureExperimentTree({ cwd, scratchDir, run: runOwnedCommand }),
        settle: (cwd, fact, deactivate, measuredTree) => settlement.settle(cwd, fact, deactivate, measuredTree),
      }),
    },
    // Finalization runs after the loop is off, so the grant does not depend
    // on experiment mode being active.
    finalizeGrant: (revision) => createFinalizeChildGrant({
      resolveSkill: (id) => revision.skills.get(id),
      scratchDir,
      workDir: currentDirectory(),
      projectRoot,
      runOwnedCommand,
      platform: process.platform,
      snapshot,
      audits,
      finalizations,
      sessionId,
      // One-shot: an explicit finalize audit reads this session's children
      // once, through one fold of their runs.
      readChildRuns: async () => {
        const metadata = await createSingleSessionMetadataProjection(projectionReader, sessionId).replay()
        const children = metadata.sessions[sessionId]?.childSessionIds ?? []
        const runs = await installedChildSessionHistory().readParentReconciliationRuns(projectionReader, sessionId, new Map(children.map((child) => [child, undefined])))
        return [...runs.values()].flatMap((child) => child.runs.at(-1) ?? [])
      },
    }),
    overrideAudit: () => overrideAudit(audits),
    guard,
    snapshot,
  }
}
