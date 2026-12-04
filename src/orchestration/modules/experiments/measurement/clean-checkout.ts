import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"

/** Runs `work` in a clean, detached worktree of `commit` under session
 *  scratch, and removes the worktree and its registration afterwards, also
 *  when `work` rejects. The experiment worktree itself is never touched. */
export async function withCleanCheckout<T>(
  input: { readonly cwd: string; readonly commit: string; readonly scratchDir: string; readonly run: OwnedCommandRunner },
  work: (dir: string) => Promise<T>,
): Promise<T> {
  await mkdir(input.scratchDir, { recursive: true })
  const dir = join(input.scratchDir, `experiment-worktree-${randomUUID()}`)
  const added = await input.run(["git", "-C", input.cwd, "worktree", "add", "--detach", dir, input.commit])
  if (added.exitCode !== 0 || added.timedOut) {
    throw new Error(`git worktree add ${added.timedOut ? "timed out" : `exited ${added.exitCode}`}: ${added.stderr.trim()}`)
  }
  try {
    return await work(dir)
  } finally {
    const removed = await input.run(["git", "-C", input.cwd, "worktree", "remove", "--force", dir])
    await rm(dir, { recursive: true, force: true })
    if (removed.exitCode !== 0 || removed.timedOut) await input.run(["git", "-C", input.cwd, "worktree", "prune"])
  }
}
