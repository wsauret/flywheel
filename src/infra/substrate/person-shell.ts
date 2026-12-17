import { Schema } from "effect"

export const ProjectShellSchema = Schema.Literals(["Bash", "PowerShell"])
export type ProjectShell = typeof ProjectShellSchema.Type

/** The managed shell of the project host, irrespective of the connected client. */
export function projectShellFor(platform: string): ProjectShell {
  return platform === "win32" ? "PowerShell" : "Bash"
}

/** Display metadata for a person's command. The launch completes before its outcome is known. */
export const PersonShellSchema = Schema.Struct({
  shell: ProjectShellSchema,
  outcome: Schema.optionalKey(Schema.Literals(["completed", "failed", "stopped", "cancelled"])),
})
export type PersonShell = typeof PersonShellSchema.Type

const PREFIX = "person-shell:"

/** Mint one runtime identity for the transcript row and its managed process. */
export function newPersonShellId(): string {
  return PREFIX + crypto.randomUUID()
}

/** Recognize the reserved namespace across handover. An id is not launch authority. */
export function isPersonShellId(id: string | undefined): boolean {
  return id?.startsWith(PREFIX) === true
}
