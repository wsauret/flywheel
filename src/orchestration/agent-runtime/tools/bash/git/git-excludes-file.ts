import { homedir } from "node:os"
import { join } from "node:path"
import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js"

/** The person's global Git excludes file as it applies to the repository at `root`: `core.excludesFile`, or Git's XDG
 *  default when it is unset. The file may not exist. */
export async function gitExcludesFile(runGit: OwnedCommandRunner, root: string): Promise<string> {
  const configured = await runGit(["git", "-C", root, "config", "--path", "--get", "core.excludesFile"], { timeoutMs: 30_000 })
  return configured.exitCode === 0 && configured.stdout.trim() !== ""
    ? configured.stdout.trim()
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "ignore")
}
