/** Memory curation for one attached chat: a run the person asks for with
 *  `/memory maintain`, and the automatic check when a learning review settles
 *  (ARCH-LEARNING-027, ARCH-LEARNING-028). Both run on the Memory Curation role
 *  through one fresh, tool-less child and record the proposal in this chat's
 *  session. Neither starts a turn: the command delivers its proposal as the
 *  turn the person asked for, and an automatic proposal waits for the
 *  reconciliation sweep at the start of the next interactive turn. */

import { randomUUID } from "node:crypto"
import type { ChatModuleHostInput } from "../../../chat/chat-module-host.js"
import { MEMORY_CURATION_ROLE_ID } from "../../../config/roles.js"
import { moduleRequirementsForContribution } from "../../../module-contract/module-requirements.js"
import { loadAgentInstructionSet } from "../../../agent-runtime/request/prompt/instructions/project-instructions.js"
import { createReviewUsageAccounting } from "./learning-review.js"
import { createLearningReviewExecution, executionCurationRequest } from "./learning-review-runner.js"
import { createMemoryStoreConfig } from "../memory-store.js"
import { buildMemoryCurationInput, readMemoryCurationState, type MemoryCurationInput, type MemoryCurationState } from "../curation/memory-curation-contract.js"
import { curateMemory, type MemoryCurationOutcome, type MemoryCurationProposal } from "../curation/memory-curation.js"
import { evaluateMemoryCurationTriggers } from "../curation/memory-journal.js"

export interface ChatMemoryCuration {
  /** One curation the person asked for. */
  requested(): Promise<MemoryCurationOutcome>
  /** The automatic check: curates when a store is due, and records nothing otherwise. */
  proposeIfDue(): Promise<void>
}

export function createChatMemoryCuration(input: ChatModuleHostInput): ChatMemoryCuration {
  const { deps, background, emit } = input
  const { sessionId, projectRoot, userDataRoot, accountHome } = deps

  const read = () => readMemoryCurationState(
    createMemoryStoreConfig(projectRoot, accountHome),
    loadAgentInstructionSet({ executionCwd: deps.executionCwd, projectRoot, accountHome, userDataRoot }),
  )
  // The skill catalog is read only for a curation that runs, and only while
  // the Skills capability is on (PI-CAP-021).
  const build = (state: MemoryCurationState): MemoryCurationInput => buildMemoryCurationInput({
    state,
    skills: deps.capabilityAccess?.available("skills") === false ? undefined : deps.definitions.skills(),
    today: new Date().toISOString().slice(0, 10),
  })

  const run = async (prepared: MemoryCurationInput, trigger: MemoryCurationProposal["trigger"]): Promise<MemoryCurationOutcome> => {
    // Curation is new optional work, so it admits for itself.
    const admission = await deps.capabilityAccess?.admit({ operation: "memory curation", required: moduleRequirementsForContribution("tools", "memory") })
    if (admission && !admission.ok) return { kind: "unavailable", reason: admission.reason }
    const usageAccounting = createReviewUsageAccounting(`memory-curation-${randomUUID()}`, (event) => {
      if (event.type === "model.usage.measured") emit("model.usage.measured", { sessionId, data: event.data })
      else emit("budget.stream.completed", { sessionId, data: event.data })
    })
    try {
      const execution = createLearningReviewExecution({
        roleId: MEMORY_CURATION_ROLE_ID,
        resolveRoles: deps.resolveRoles,
        projectRoot,
        userDataRoot,
        accountHome,
        executionCwd: deps.executionCwd,
        moduleSelection: deps.moduleSelection(),
        signal: background.signal,
        onBudgetEvent: usageAccounting.observe,
        captureProviderConnection: deps.captureProviderConnection,
        treeRootSessionId: sessionId,
      })
      return await curateMemory({
        input: prepared,
        request: executionCurationRequest(execution),
        record: async (fact) => { await deps.infra.sessionEventWriter.record(fact) },
        sessionId,
        trigger,
        signal: background.signal,
      })
    } finally {
      usageAccounting.finish()
    }
  }

  return {
    async requested() {
      const state = read()
      if (state.kind === "unreadable") return { kind: "unavailable", reason: state.reason }
      return run(build(state.state), { kind: "requested" })
    },
    async proposeIfDue() {
      await evaluateMemoryCurationTriggers({
        reader: deps.infra.projectionReader,
        read,
        run: async (state, reasons) => { await run(build(state), { kind: "automatic", reasons }) },
      })
    },
  }
}
