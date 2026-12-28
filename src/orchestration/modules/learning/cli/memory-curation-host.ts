/** Runs one memory curation for a project from the command line (PI-AGENT-154).
 *
 *  The command prints the proposal and changes no memory: it records only the
 *  proposal fact. It assembles a provider the way skill maintenance does, and
 *  makes no provider request when a store does not decode. */

import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { createKeyResolver, createOwnedCredentialCommandRunner } from "../../../../infra/providers/auth/resolve-key.js"
import type { LauncherScope } from "../../../../infra/process-supervisor.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { AuthProfileManager } from "../../../auth/auth-profile-manager.js"
import { captureRuntimeConfigRequest } from "../../../config/request-config.js"
import { MEMORY_CURATION_ROLE_ID } from "../../../config/roles.js"
import { runHeadlessBootstrap } from "../../../app-service/headless/headless-bootstrap.js"
import { moduleRequirementsForContribution } from "../../../module-contract/module-requirements.js"
import { createSessionFactWriter } from "../../../session/persistence/session-fact-writer.js"
import { resolveHeadlessAuthProfile, withHeadlessProfileRuntime } from "../../../app-service/auth/headless/headless-profile-runtime.js"
import { loadAgentInstructionSet } from "../../../agent-runtime/request/prompt/instructions/project-instructions.js"
import { createLearningReviewExecution, executionCurationRequest } from "../review/learning-review-runner.js"
import { createMemoryStoreConfig } from "../memory-store.js"
import { buildMemoryCurationInput, readMemoryCurationState } from "../curation/memory-curation-contract.js"
import { curateMemory, type MemoryCurationOutcome } from "../curation/memory-curation.js"

/** The aggregate the command line records its proposals under: a command-line
 *  run belongs to no chat. */
const CLI_CURATION_SESSION = "memory-curation"

export async function runMemoryCurationForProject(input: {
  readonly directories: StartupDirectories
  readonly launcher: LauncherScope
}): Promise<MemoryCurationOutcome> {
  const { directories } = input
  const { projectRoot, stateDir, executionCwd, userDataRoot, accountHome } = directories
  return await runHeadlessBootstrap<MemoryCurationOutcome>({ directories, launcher: input.launcher }, async ({ capabilityPolicy, moduleSelection, definitions, runtimeConfig, eventWriter }) => {
    const admission = await capabilityPolicy.policy.admit({ operation: "memory:maintain", required: moduleRequirementsForContribution("tools", "memory") })
    if (!admission.ok) return { result: { kind: "unavailable", reason: admission.reason } }
    const read = readMemoryCurationState(
      createMemoryStoreConfig(stateDir, accountHome),
      loadAgentInstructionSet({ executionCwd, projectRoot, stateDir, accountHome, userDataRoot }),
    )
    if (read.kind === "unreadable") return { result: { kind: "unavailable", reason: read.reason } }
    const curationInput = buildMemoryCurationInput({
      state: read.state,
      skills: capabilityPolicy.policy.enabled("skills") ? definitions.skills() : undefined,
      today: new Date().toISOString().slice(0, 10),
    })
    try {
      const config = runtimeConfig.snapshot().config
      const authProfile = await resolveHeadlessAuthProfile(new AuthProfileManager({ ...directories, config: () => config }))
      const requestConfig = captureRuntimeConfigRequest(runtimeConfig.snapshot(), authProfile.id)
      const resolveKey = createKeyResolver(createOwnedCredentialCommandRunner(input.launcher))
      return await withHeadlessProfileRuntime({
        userDataRoot,
        profile: authProfile,
        moduleSelection,
        allowTrainingRoutes: requestConfig.allowTrainingRoutes,
        resolveKey,
        captureRuntimeConfig: () => requestConfig,
        workflowPreparation: { ...directories, definitions, moduleSelection, launcher: input.launcher, resolveKey, capabilities: capabilityPolicy.policy },
      }, async (wfDeps): Promise<{ result: MemoryCurationOutcome }> => {
        const execution = createLearningReviewExecution({
          roleId: MEMORY_CURATION_ROLE_ID,
          projectRoot, stateDir, userDataRoot, accountHome, executionCwd,
          moduleSelection: moduleSelection(),
          captureProviderConnection: wfDeps.captureProviderConnection,
        })
        const writer = createSessionFactWriter({ sessionId: CLI_CURATION_SESSION, writer: eventWriter })
        try {
          const outcome = await curateMemory({
            input: curationInput,
            request: executionCurationRequest(execution),
            record: async (fact) => { await writer.record(fact) },
            sessionId: null,
            trigger: { kind: "requested" },
          })
          return { result: outcome }
        } finally {
          writer.dispose()
        }
      })
    } catch (error) {
      return { result: { kind: "unavailable", reason: errorMessage(error) } }
    }
  })
}
