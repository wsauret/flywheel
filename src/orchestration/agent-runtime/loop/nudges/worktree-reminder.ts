/**
 * The reminder for Git worktrees that the agent's own commands created and
 * that still exist when its turn ends or it starts its handoff
 * (ARCH-TOOLS-060, ARCH-DIRECTORIES-016, PI-AGENT-157). A worktree is named
 * once while it holds unpublished work, so an agent that keeps one and says
 * why is not asked again, and once more when it becomes published, because
 * then the remote branch restores it. The agent then removes it or records why
 * it stays. A worktree that contains the chat's current execution directory is
 * in use: it is named only once it is published, or as unpublished once the
 * chat moves out of it.
 */
import { Log } from "../../../../infra/diagnostics/log.js";
import type { CreatedWorktrees } from "../../tools/bash/git/created-worktrees.js";

const log = Log.create({ service: "agent-loop" });

/** An agent with a parent reports a kept worktree to it. A chat does not, because the person never deals with worktrees
 *  (PI-AGENT-178). */
const WHERE_TO_SAY_WHY = "Then record its path and the reason in your handoff, or, when you talk to the person, in your checkpoint and not in your message.";

/** Answers the reminder for the created worktrees that are due one by the
 *  record's last refresh (`CreatedWorktrees.remind`), or undefined when there
 *  are none. `executionCwd` is the agent's current directory. */
export function worktreeReminder(worktrees: CreatedWorktrees | undefined, executionCwd: string, providerSessionKey: string): string | undefined {
  const due = worktrees?.remind(executionCwd);
  if (!due || (due.unpublished.length === 0 && due.published.length === 0)) return undefined;
  log.info("worktrees that this session created still exist; reminding the agent", { unpublished: due.unpublished, published: due.published, providerSessionKey });
  const parts: string[] = [];
  if (due.unpublished.length > 0) {
    parts.push(`[worktree reminder] These Git worktrees, which your commands created, still exist:\n${list(due.unpublished)}\nFinish and remove each one before you hand off or report. Keep one only when it holds unpublished work, which is an uncommitted or untracked change or a commit on no remote branch. ${WHERE_TO_SAY_WHY}`);
  }
  if (due.published.length > 0) {
    parts.push(`[worktree reminder] These Git worktrees, which your commands created, are clean, and every commit in them is on a remote branch:\n${list(due.published)}\nRemove each one with \`git worktree remove <path>\`. You can bring one back later with \`git worktree add <path> <branch>\`. Removal can lose ignored dependency installs, caches, and build output; first move out any other ignored file that you still need. When you work inside one, move back to the project root first. Keep one only when you still need it. ${WHERE_TO_SAY_WHY}`);
  }
  return parts.join("\n\n");
}

function list(paths: readonly string[]): string {
  return paths.map((path) => `- ${path}`).join("\n");
}
