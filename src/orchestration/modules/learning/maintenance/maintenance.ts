import { Log } from "../../../../infra/diagnostics/log.js"
import { createRuntimeConfigOwner } from "../../../config/runtime-config-owner.js"
import { configSection } from "../../../config/schema/config-section.js"
import { startModulePolicy } from "../../../config/policy/module-policy.js"
import { createSessionFactWriter } from "../../../session/persistence/session-fact-writer.js"
import { moduleRequirementsForContribution } from "../../../module-contract/module-requirements.js"
import type { ModuleMaintenanceInput } from "../../../module-contract/module-seams.js"
import { skillsConfigSection } from "../config.js"
import { applySkillLifecycleTransitions, type SkillPruneReport } from "./skill-prune.js"
import { refreshSkillLoadStatsSnapshot, skillActivitySource } from "../skills/skill-load-stats.js"
import { runSkillCorpusCleanupForProject } from "./skill-corpus-cleanup-host.js"
import { createInstalledDefinitionRegistry } from "../../../app-service/definitions/definition-catalog.js"

const log = Log.create({ service: "runtime-maintenance" })

/** Runs the deterministic lifecycle pass, then the optional corpus pass
 *  (ARCH-RUNTIME-044). A failed pass does not stop the next one, and the
 *  rejection carries every failure. An abort ends the run. */
export async function maintainLearning(input: ModuleMaintenanceInput): Promise<void> {
  const failures: unknown[] = []
  for (const pass of [maintainSkillLifecycleIfAdmitted, maintainSkillCorpus]) {
    try {
      await pass(input)
    } catch (error) {
      if (input.signal.aborted) throw error
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, "Learning maintenance failed")
}

async function maintainSkillCorpus(input: ModuleMaintenanceInput): Promise<void> {
  input.signal.throwIfAborted()
  await runSkillCorpusCleanupForProject(input)
  log.info("startup skill corpus cleanup done")
}

/** The lifecycle half of maintenance, gated on current capability
 *  configuration.
 *
 *  Pruning archives managed skill packages, so it is managed-learning mutation
 *  and needs Skills plus Learning. This Worker is its own realm, so it admits
 *  for itself rather than trusting the host that spawned it. */
export async function maintainSkillLifecycleIfAdmitted(input: Pick<ModuleMaintenanceInput, "directories" | "reader" | "writer" | "signal">): Promise<{ readonly ran: boolean; readonly reason?: string }> {
  const { directories, signal } = input
  signal.throwIfAborted()
  const runtimeConfig = await createRuntimeConfigOwner({ userDataRoot: directories.userDataRoot, watch: false })
  let started: Awaited<ReturnType<typeof startModulePolicy>> | undefined
  try {
    started = await startModulePolicy({ userDataRoot: directories.userDataRoot }, runtimeConfig)
    const admission = await started.policy.admit({ operation: "skill lifecycle maintenance", required: moduleRequirementsForContribution("tools", "skill_manage") })
    if (!admission.ok) {
      log.info("startup skill lifecycle maintenance skipped", { reason: admission.reason })
      return { ran: false, reason: admission.reason }
    }
    signal.throwIfAborted()
    await maintainSkillLifecycle(input, configSection(runtimeConfig.snapshot().config, skillsConfigSection))
    return { ran: true }
  } finally {
    await started?.dispose()
    await runtimeConfig.dispose()
  }
}

async function maintainSkillLifecycle(input: Pick<ModuleMaintenanceInput, "directories" | "reader" | "writer" | "signal">, skillsConfig: typeof skillsConfigSection.schema.Type): Promise<void> {
  const { directories, reader, signal } = input
  // One reader for this job's snapshot, activity fold and locked rechecks.
  // A withdrawal during a page must also stop publication of its result.
  const history: ModuleMaintenanceInput["reader"] = {
    ...reader,
    async readPage(...args) {
      signal.throwIfAborted()
      const page = await reader.readPage(...args)
      signal.throwIfAborted()
      return page
    },
  }
  log.info("startup skill lifecycle maintenance start")
  const writer = createSessionFactWriter({ sessionId: "skill-pruner", writer: input.writer })
  let report: SkillPruneReport
  try {
    signal.throwIfAborted()
    const loads = await refreshSkillLoadStatsSnapshot(history, writer, input.writer)
    signal.throwIfAborted()
    const definitions = createInstalledDefinitionRegistry(directories)
    report = await applySkillLifecycleTransitions({
      ...await skillActivitySource(history, loads),
      registry: definitions.skills,
      directories,
      signal,
      staleAfterDays: skillsConfig.stale_after_days,
      archiveAfterDays: skillsConfig.archive_after_days,
      record: (fact) => writer.record(fact),
    })
  } finally {
    writer.dispose()
  }
  log.info("startup skill lifecycle maintenance done", {
    // A zero archive window disables the pass inside the pruner, which reports
    // it as an empty walk; the setting is logged so the two are not confused.
    enabled: skillsConfig.archive_after_days !== 0,
    checked: report.checked,
    archived: report.archived.length,
    stale: report.stale.length,
  })
}
