import type { SkillStoreRoot } from "../../../workflows/skills/skills.js"
import type { CapabilityAccess } from "../../agent-runtime/tools/types.js"
import type { DefinitionReconciliationInput } from "../../module-contract/module-seams.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { reconcileGlobalSkillOperations, reconcileGlobalSkillStores } from "./skills/global-skill-mutation.js"

const log = Log.create({ service: "definition-reconciliation" })

/** Reloading installed definitions is mandatory. Only this optional mutation
 *  phase asks for managed-write authority before it changes a global store. */
export async function reconcileDefinitionRoots(options: {
  readonly roots: readonly SkillStoreRoot[]
  readonly capabilities?: Pick<CapabilityAccess, "admit">
}): Promise<void> {
  if (!await admitReconciliation(options.capabilities)) return
  for (const root of options.roots.filter((candidate) => candidate.owned && candidate.reach === "global")) {
    reconcileGlobalSkillOperations(root.dir)
  }
}

/** Each start and each reload asks the current policy again, while installed
 *  definitions stay readable. */
export async function reconcileLearningDefinitions(input: DefinitionReconciliationInput): Promise<void> {
  if (await admitReconciliation(input.capabilities)) reconcileGlobalSkillStores(input.directories)
}

async function admitReconciliation(capabilities: Pick<CapabilityAccess, "admit"> | undefined): Promise<boolean> {
  if (!capabilities) return true
  const admission = await capabilities.admit({ operation: "global skill reconciliation", required: ["skills", "learning"] })
  if (admission.ok) return true
  log.debug(`global skill reconciliation skipped: ${admission.reason}`)
  return false
}
