/** What an agent reads when the machine under it changed (PI-CLOUD-014). */

import { memoryGB, type MachineMemory } from "../../../../../protocol/modules/cloud-agents.js"
import type { HeldCapture } from "../files/machine-work.js"

/** Why the agent's files are on another machine than before. `rested`: the machine ended while the agent waited for a
 *  Resume. `moved`: the project's folder or its data has another path than on the machine. `kept`: the work of a run or an attempt that ended without landing. */
export type ChangeCause = "lost" | "limit" | "moved" | "rested" | "kept"

export interface MachineChange {
  readonly cause: ChangeCause
  readonly memory?: MachineMemory | undefined
  /** The capture that the new machine continues from, or undefined for the files that landed or that the agent began with. */
  readonly held: HeldCapture | undefined
  /** The commands that ran, as their calls state them. */
  readonly commands: readonly string[]
  readonly now: number
}

const WHY = {
  lost: "Your cloud machine was lost, and a new one replaces it.",
  limit: "Your cloud machine reached its longest life of eight hours, and a new one replaces it.",
  moved: "The project moved to another folder, and a new cloud machine with its new paths replaces yours.",
  rested: "Your cloud machine ended while you waited, and a new one replaces it.",
  kept: "Your cloud machine continues the file changes of an earlier run that did not land in the project.",
} as const satisfies { readonly [Cause in ChangeCause]: string }

const ageText = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1_000))
  return seconds < 120 ? `${seconds} seconds` : seconds < 7_200 ? `${Math.round(seconds / 60)} minutes` : `${Math.round(seconds / 3_600)} hours`
}

/** A machine-wide warning: the kernel count does not identify the affected command. */
export const memoryText = (kills: number, totalBytes: number): string =>
  `[Linux ended ${kills} ${kills === 1 ? "process" : "processes"} because memory ran out. The machine has ${memoryGB(totalBytes)} GB in total. Commands share less than that. Run less at once, or use less memory.]`

export function changeText({ cause, held, commands, now, memory }: MachineChange): string {
  const usage = cause === "lost" && memory ? ` It had used up to ${memoryGB(memory.peakBytes)} GB of its ${memoryGB(memory.totalBytes)} GB of memory.` : ""
  const complete = cause === "limit" || cause === "moved" || cause === "kept"
  const files = held === undefined
    ? "Your directory has the files that it had when you started, or when your changes last landed in the project."
    : `Your directory has your file changes as they were ${ageText(now - held.atMs)} ago.${complete ? "" : " Later changes are lost."}`
  return [
    `[${WHY[cause]}${usage} ${files} Ignored files, commits, stashes, and running processes of the earlier machine are gone${cause === "kept" ? "" : ", and a call that was cut may have done nothing"}.`,
    ...(held && held.omitted.length > 0 ? [`These changes were too large to leave the earlier machine, so they are lost: ${held.omitted.join(", ")}`] : []),
    ...(held && held.conflicts.length > 0 ? [`These files can still have conflict markers: ${held.conflicts.join(", ")}`] : []),
    ...(commands.length > 0 ? ["These commands ran and ended with the machine:", ...commands.map((command) => `- ${command}`)] : []),
    "Look at your files before you go on.]",
  ].join("\n")
}

export const setupFailureText = (output: string): string =>
  `[The setup script of the project failed on your cloud machine, so programs that it installs can be missing. Its output ended with:\n${output}]`
