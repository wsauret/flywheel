import type { RuntimeModulesView } from "../../../runtime/module-protocol-types.js"
import type { UpdateAutoInstall } from "../../../runtime/update-protocol-types.js"

/** How every client words the two runtime policies an override can hold for
 *  one run: persistent processes, which a command-line flag can force on, and
 *  automatic updates, which the environment can hold off.
 *
 *  A switch for either always writes the stored setting, also while an
 *  override holds the policy: the stored setting is what the next run reads.
 *  So the words say what the write changed and what stays in force now. */

type PersistentProcesses = Pick<RuntimeModulesView["persistentProcesses"], "forcedByCli" | "persisted">
type AutoInstall = Pick<UpdateAutoInstall, "forcedOff" | "persisted">

/** The words of one policy's switch. */
export interface RuntimePolicyCopy {
  /** The detail under the control while an override holds the policy for
   *  this run, or undefined when nothing overrides it. */
  readonly override: string | undefined
  /** What a successful press of the switch changed. The switch writes the
   *  opposite of the stored setting. */
  readonly saved: string
}

export function persistentProcessesCopy(policy: PersistentProcesses): RuntimePolicyCopy {
  return { override: persistentProcessesOverride(policy), saved: persistentProcessesSaved(policy, !policy.persisted) }
}

/** The switch and Status read the same stored setting and run override. */
export function autoInstallCopy(policy: AutoInstall): RuntimePolicyCopy & { readonly summary: string } {
  return {
    override: autoInstallOverride(policy),
    saved: autoInstallSaved(policy, !policy.persisted),
    summary: `Automatic updates ${policy.persisted ? "on" : "off"}${policy.forcedOff ? ", held off for this run" : ""}`,
  }
}

/** The command line can force persistent processes on. */
function persistentProcessesOverride(policy: PersistentProcesses): string | undefined {
  return policy.forcedByCli ? "On for this run by the command line. The switch sets the stored setting for future runs." : undefined
}

/** The environment can hold automatic updates off. */
function autoInstallOverride(policy: AutoInstall): string | undefined {
  return policy.forcedOff ? "Off for this run by the environment. The switch sets the stored setting for future runs." : undefined
}

/** What a successful Persistent processes write changed. */
function persistentProcessesSaved(policy: PersistentProcesses, enabled: boolean): string {
  if (enabled) return "Persistent processes on for future runs"
  return policy.forcedByCli ? "Persistent processes off for future runs; still on for this run by the command line" : "Persistent processes off for future runs"
}

/** What a successful Automatic updates write changed. */
function autoInstallSaved(policy: AutoInstall, enabled: boolean): string {
  if (!enabled) return "Automatic updates off"
  return policy.forcedOff ? "Automatic updates on for future runs; still off for this run by the environment" : "Automatic updates on"
}
