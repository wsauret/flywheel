import { Schema } from "effect"

import type { OpenOnAnotherSystem } from "./serve-handshake.js"

/** Which other Flywheel process has a project open: the account service of a
 *  lane, a headless run that hosts its own runtime, or a process on another
 *  system, such as a container. One on another system may have ended without a
 *  word (`another-system`), unless the kernel proves that it runs
 *  (`running-on-another-system`), as it can between two containers. */
export const ProjectHolderSchema = Schema.Literals(["installed", "dev", "headless", "another-system", "running-on-another-system"])
export type ProjectHolder = typeof ProjectHolderSchema.Type

/** The holder that a refusal for another system names. */
export function holderOnAnotherSystem({ running }: OpenOnAnotherSystem): ProjectHolder {
  return running ? "running-on-another-system" : "another-system"
}

export function isOnAnotherSystem(holder: ProjectHolder | undefined): boolean {
  return holder === "another-system" || holder === "running-on-another-system"
}

/** How many minutes a disconnected client keeps its project open. */
export const HOLD_MINUTES = 20
/** Why a project whose tabs the person closed can still be open, as each
 *  command that refuses an open project says. */
export const PROJECT_STAYS_OPEN = `A project stays open while work runs in it, and for ${HOLD_MINUTES} minutes after its last tab closes.`

/** Why Flywheel refuses to forget a project that a Flywheel process still has open. */
export function projectInUse(label: string): string {
  return `A Flywheel process has ${label} open. ${PROJECT_STAYS_OPEN} Close the project's tabs, let its work finish, wait ${HOLD_MINUTES} minutes, then remove it from the list.`
}
