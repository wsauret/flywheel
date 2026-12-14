import type { FrontendMutation } from "../runtime/app-service-types.js"
import type { RuntimeModulesView } from "../runtime/module-protocol-types.js"
import type { UpdateAutoInstall } from "../runtime/update-protocol-types.js"
import { settingCatalogRow, type SettingRowId } from "./setting-catalog.js"

/** Confirm the profile the person saw, never the one that replaced it. */
export const RESET_PROFILE_CHANGED = "The profile changed. Nothing was reset. Check the active profile and try again."
export const RESET_POLICIES_PENDING = "Runtime policies are not available yet. Try again in a moment."

export function resetSettingsDetail(profile: string): string {
  return `Reset shared settings and the ${profile} profile's module and provider settings. Apply the Full preset, turn automatic updates on and persistent processes off. Keep project preferences, accounts and model choices.`
}

type PolicyResult = Promise<{ ok: true } | { ok: false; error: string | { message: string } }>
type ModuleExpectation = Extract<FrontendMutation, { type: "settings.set_modules" }>["expected"]

interface ResetPolicyExpectations {
  modules: ModuleExpectation
  persistentProcesses: boolean
  autoInstall: boolean
}

/** Return undefined until both views are ready. Capture their expectations before
 * config.reset and call the returned operation only after it commits. */
export function prepareSettingsReset(view: RuntimeModulesView | undefined, autoInstall: UpdateAutoInstall | undefined) {
  if (!view || !autoInstall) return undefined
  const { moduleIds, requireWorkflowConfirmation, descriptorIdentity } = view
  const expected = {
    modules: { moduleIds, requireWorkflowConfirmation, descriptorIdentity },
    persistentProcesses: view.persistentProcesses.persisted,
    autoInstall: autoInstall.persisted,
  }
  return (writes: PolicyWrites) => resetRuntimePolicies(expected, writes)
}

interface PolicyWrites {
  setModules: (preset: "full", expected: ModuleExpectation) => PolicyResult
  setPersistentProcesses: (expected: boolean, enabled: boolean) => PolicyResult
  setUpdateAutoInstall: (expected: boolean, value: boolean) => PolicyResult
  describeFailure: (cause: unknown) => string
}

async function resetPolicy(writes: PolicyWrites, id: SettingRowId, write: () => PolicyResult) {
  const { label } = settingCatalogRow(id)
  try {
    const result = await write()
    if (result.ok) return []
    return [`${label}: ${typeof result.error === "string" ? result.error : result.error.message}`]
  } catch (cause) {
    return [`${label}: ${writes.describeFailure(cause)}`]
  }
}

/** After config.reset commits, attempt all independent policy writes and report every refusal. */
async function resetRuntimePolicies(expected: ResetPolicyExpectations, writes: PolicyWrites): Promise<string | undefined> {
  const failures = (await Promise.all([
    resetPolicy(writes, "capability-preset", () => writes.setModules("full", expected.modules)),
    resetPolicy(writes, "allow-persistent-processes", () => writes.setPersistentProcesses(expected.persistentProcesses, false)),
    resetPolicy(writes, "auto-install", () => writes.setUpdateAutoInstall(expected.autoInstall, true)),
  ])).flat()
  return failures.length ? `Reset partially completed: ${failures.join("; ")}` : undefined
}
