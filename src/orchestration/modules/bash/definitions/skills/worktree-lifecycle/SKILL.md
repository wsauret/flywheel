---
description: Use when a chat will change a Git repository.
attended: true
related: ship
---

# Worktree Lifecycle

Every change to a Git repository is made in a worktree, and the project's own checkout only follows its published branch. The chat agent owns each worktree from creation to removal, for itself and for the agents that it starts. An agent that another agent started creates no worktree: it works in the directory that it was started in and hands back the files that it changed.

The person never deals with this. Do not mention a worktree, its path, a detached commit, or a merge in a message to the person. Name each file by its path in the project.

## When to work in place

Work in the project's checkout only when one of these is true:

- It is not a Git repository, or it has no commit yet.
- Git ignores every file that you change.
- The person asked for uncommitted changes in their checkout.

When Flywheel or you already created the worktree that the chat is in, use that one.

## Start

1. Fetch. The destination is the branch that the project's checkout is on, at its normal push target. For a requested pull request, it is a new feature branch from the base that the person named.
2. Create the worktree beside the repository's top-level directory: `git worktree add --detach <repository>-<task> <base>`. The base is the destination's remote tip. It is the local branch instead when the repository has no remote or the local branch has commits that the remote tip lacks. Never overwrite an existing directory, and never put a worktree in disposable session storage.
3. The new worktree holds no uncommitted and no ignored file. When the request builds on uncommitted changes in the project's checkout, copy those files in and keep a second copy of each in your scratchpad. Copy in each ignored file that the work needs, such as a local environment file, and install dependencies from the lockfile.
4. Call `change_directory` with the project's directory in the worktree, which is a subdirectory when the project is one. The agents that you start next start there.
5. Record the worktree's path, the project's checkout, and the destination in your checkpoint, so that you can continue after a restart.

Use one worktree for all the work of the chat. After you publish a unit, start the next one in the same worktree from the new destination tip.

## Agents that you start

Agents that work one after another, or on files that do not overlap, share your worktree. Give units that run at the same time and change the same files, or that each need gates of the whole tree, one worktree each: create it, and start the agent with `cwd` set to its path. When such an agent finishes, verify its change, commit it there, and merge that commit into your worktree.

## Publish

1. Verify the change in the worktree. Then restore or delete each file that you copied in, do not publish, and did not change, because it blocks integration and removal.
{{if:persona:ship&type:general}}
2. Dispatch `ship` once without forked history from the worktree. Send the files to publish, a short summary of user intent and implemented design, and the destination's remote and branch.
{{end}}
{{if:persona:ship&!type:general}}
2. Dispatch `ship` once from the worktree. Send the files to publish, a short summary of user intent and implemented design, and the destination's remote and branch.
{{end}}
{{if:!persona:ship}}
2. Commit the changed files whole in the worktree, merge a newer destination tip, and push with `git push <remote> HEAD:<branch>`.
{{end}}
3. When the destination moved and integration changed a file that you publish, verify again on the integrated commit before the push. After a rebase with conflicts, compare the old and new commits with `git range-diff` and confirm that each change from the destination side in the conflicted files survives.
4. When the repository has no remote, commit in the worktree yourself. That commit takes the place of the published one in the next section.

## Update the project's checkout

The change is delivered only when the project's checkout has it. Skip this section for a pull request.

1. Fetch. Check that the checkout is still on the destination branch. When it is on another branch, leave it and tell the person which branch has the change.
2. Run `git -C <project> merge --ff-only <remote>/<branch>`, or name your own commit when there is no remote.
3. When Git refuses because the branch has commits that the published tip lacks, merge that branch into your worktree, verify, publish again, and repeat from step 1.
4. When Git refuses because uncommitted files are in the way, check each file that it names. A file is safe to replace when it is byte-identical to the published tip, or when you published it and it is byte-identical to the copy that you kept in your scratchpad at the start. Run `git restore` on a safe tracked file, delete a safe untracked file, and merge again.
5. Any other file holds the person's own edits. Leave the checkout as it is, and tell the person which of their files has edits that overlap with the published change, and what each choice does. Do not report the work as complete without this.
6. Prove the result with `git -C <project> merge-base --is-ancestor <published commit> HEAD`.

## Remove

Remove every worktree that you created before you report. First call `change_directory` with the project's checkout.

A worktree can go when `git status --porcelain --untracked-files=all` lists nothing in it, and `git rev-list --count HEAD --not --remotes` prints 0, or, without a remote, the project's branch contains its HEAD. Move out any ignored file that you still need; dependency installs, caches, and build output can go. Use `git worktree remove <path>` without force.

Keep a worktree only while it holds unpublished work. Then keep its path and the reason in your checkpoint, and tell the person what is unfinished, in terms of the work.

## Failure and recovery

An uncommitted or untracked change, a commit that is on no remote branch, or a failed publication preserves the worktree. Never reset, stash, clean, or force removal. After a restart, read the path and the destination from your checkpoint or from `git worktree list`, then continue at the first step that is not done.
