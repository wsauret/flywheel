/** The executable's internal components select their role before application
 * modules load. Command builders and the entry share these exact markers. */
export const EXECUTABLE_ROLES = {
  guardian: "--internal-role=guardian",
  commandSupervisor: "--internal-role=command-supervisor",
  binaryInstall: "--internal-role=binary-install",
  projectExecutor: "--internal-role=project-executor",
  mutationGit: "--internal-role=mutation-git",
  antigravityGate: "--internal-role=antigravity-gate",
} as const

export type ExecutableRole = typeof EXECUTABLE_ROLES[keyof typeof EXECUTABLE_ROLES]

/** The variable that selects the browser handoff helper: the absolute path of
 *  the file that the helper writes its URL argument to. A program that runs
 *  the executable as its `BROWSER` cannot give it a role marker, because it
 *  passes the URL as the only argument, so this role is selected by its
 *  environment (`writeBrowserHandoff`). */
export const BROWSER_HANDOFF_VARIABLE = "FLYWHEEL_BROWSER_HANDOFF"

/** The arguments that the person or the launching program gave, after the
 *  program and, when Bun inserted one, its absolute entry path. Bun inserts
 *  that path also as the virtual entry of a compiled binary. */
export function userArguments(argv: readonly string[]): readonly string[] {
  return argv.slice(/^[\\/]|^[A-Za-z]:[\\/]/.test(argv[1] ?? "") ? 2 : 1)
}

/** Only the first user argument can select a role. */
export function internalExecutableRole(argv: readonly string[]): ExecutableRole | undefined {
  const candidate = userArguments(argv)[0]
  return Object.values(EXECUTABLE_ROLES).find((role) => role === candidate)
}

/** What this process starts as: the internal role that its first user
 *  argument names, else the browser handoff helper when its environment names
 *  one, else the person's command. The role comes first, because a process
 *  in a role can carry the handoff variable: the command supervisor that
 *  starts a login's CLI runs with the CLI's environment. */
export function executableEntry(argv: readonly string[], env: { readonly [name: string]: string | undefined }): ExecutableRole | "browser-handoff" | undefined {
  return internalExecutableRole(argv) ?? (env[BROWSER_HANDOFF_VARIABLE] === undefined ? undefined : "browser-handoff")
}
