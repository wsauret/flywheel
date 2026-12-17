/**
 * The operating-system restriction that the macOS acceptance harness puts on
 * every agent shell and its descendants (ARCH-TOOLS-067).
 *
 * The harness launches the installed build with its own release harness
 * identity and a Seatbelt profile fragment. The shell launcher runs every
 * agent shell under that fragment, combined with the worktree guard of a
 * mutating command into one profile, because macOS refuses a second
 * sandbox inside the first. A launch with the identity and no fragment
 * refuses every command, and a build that predates the identity refuses its
 * hub binding, so a test never runs an unrestricted shell. An ordinary launch
 * states no identity and is never restricted: this is a test environment
 * boundary, not a command policy of the product (ARCH-TOOLS-039).
 */

import type { LauncherScope } from "../../../../infra/process-supervisor.js";

type Environment = { readonly [name: string]: string | undefined };

/** The release harness identity of the macOS acceptance harness. It differs
 *  from the shared release identity, so a build that cannot apply the
 *  restriction refuses the launch instead of ignoring it. */
export const SHELL_RESTRICTED_HARNESS_ID = "macos-acceptance-shell-restriction-v1";

/** Seatbelt rules that every agent shell runs under, after `(allow default)`
 *  and any worktree guard rules, so they win over both. */
export interface ShellRestriction {
  readonly rules: string;
}

/** Applies the worktree profile and the harness rules in one macOS sandbox.
 *  With neither restriction there is no sandbox. */
export function restrictedArgv(restriction: ShellRestriction | undefined, argv: readonly string[], worktreeProfile?: string): string[] {
  if (!restriction && worktreeProfile === undefined) return [...argv];
  const profile = worktreeProfile ?? "(version 1)\n(allow default)";
  return ["/usr/bin/sandbox-exec", "-p", restriction ? `${profile}\n${restriction.rules}` : profile, ...argv];
}

/** `spawnOwned` with every launch under `restriction`; `spawnOwned` itself without one. */
export function restrictedLauncher(restriction: ShellRestriction | undefined, spawnOwned: LauncherScope["spawnOwned"]): LauncherScope["spawnOwned"] {
  return restriction ? (argv, options) => spawnOwned(restrictedArgv(restriction, argv), options) : spawnOwned;
}

/** The environment that launches a build under the macOS acceptance harness with `rules`. */
export function shellRestrictionEnvironment(rules: string) {
  return { FLYWHEEL_INTERNAL_RELEASE_HARNESS: SHELL_RESTRICTED_HARNESS_ID, FLYWHEEL_INTERNAL_SHELL_RESTRICTION: rules } as const;
}

/** The restriction that `env` states: none without the acceptance harness
 *  identity, whatever else it holds. Throws when the identity comes without
 *  its rules. */
export function harnessShellRestriction(env: Environment): ShellRestriction | undefined {
  if (env.FLYWHEEL_INTERNAL_RELEASE_HARNESS !== SHELL_RESTRICTED_HARNESS_ID) return undefined;
  const rules = env.FLYWHEEL_INTERNAL_SHELL_RESTRICTION;
  if (rules === undefined || rules.trim().length === 0) {
    throw new Error("the macOS acceptance harness launched this build without its shell restriction in FLYWHEEL_INTERNAL_SHELL_RESTRICTION");
  }
  return { rules };
}
