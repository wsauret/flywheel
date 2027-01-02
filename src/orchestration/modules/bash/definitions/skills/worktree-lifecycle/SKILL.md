---
description: Use before any edit in a Git repository.
attended: true
section: worktrees
related: ship
---

# Worktree Lifecycle

A worktree is temporary isolation, not disposable work. Preserve ownership, destination, and every diff until it is on a remote branch, and, when the work integrates, until integration is proved.

{{if:section:worktrees&workflow}}
Every edit to a file that Git tracks is made in a worktree, never in the project's checkout. This holds for your own edits and for those of each agent and workflow that you start. How you divide the work is your choice: one worktree for each agent, workflow, or independent piece of work keeps parallel work apart, and agents can share one when their files do not overlap. A chat moves into a worktree with `change_directory` for its own edits, starts other agents with `cwd` set to theirs, and keeps each path and destination in its checkpoint. Work in the project's checkout only when the person asks for uncommitted changes there, or when the directory has no Git history.
{{end}}
{{if:section:worktrees&subagent&!workflow}}
Every edit to a file that Git tracks is made in a worktree, never in the project's checkout. This holds for your own edits and for those of each agent that you start. How you divide the work is your choice: one worktree for each agent or independent piece of work keeps parallel work apart, and agents can share one when their files do not overlap. A chat moves into a worktree with `change_directory` for its own edits, starts other agents with `cwd` set to theirs, and keeps each path and destination in its checkpoint. Work in the project's checkout only when the person asks for uncommitted changes there, or when the directory has no Git history.
{{end}}
{{if:section:worktrees&!subagent&!workflow}}
Every edit to a file that Git tracks is made in a worktree, never in the project's checkout. How you divide the work is your choice: one worktree for each independent piece of work keeps parallel work apart. A chat moves into a worktree with `change_directory` for its own edits and keeps each path and destination in its checkpoint. Work in the project's checkout only when the person asks for uncommitted changes there, or when the directory has no Git history.
{{end}}

Worktrees are of no interest to the person. In a message to the person, do not mention them or ask about them.

## Input and ownership

Start with create or adopt action, canonical path, branch or base, intended destination, integration method, and owner. Record these before mutation. Require Bash and Git before mutation, use a stable sibling path, and never overwrite existing work or place a worktree in disposable session storage.

A check-only worktree is detached at one commit and exists only to run gates, for example when the shared checkout cannot build. You may copy uncommitted files into it. It holds no work of its own, so its creator removes it before handoff.

## Method

1. Create or adopt the worktree and keep its ownership record current. Create a new worktree, or a plain branch, from a freshly fetched destination tip: name `<remote>/<branch>` as the start point, never the current checkout or a local branch. Then `git rev-list --count HEAD..<remote>/<branch>` must print 0. In a new worktree, install dependencies from the lockfile before the first gate.
2. Keep work durable through commits or an explicit handoff before the owner exits.
3. After a rebase with conflicts, compare the old and new commits with `git range-diff` and confirm that each change from the destination side in the conflicted files survives.
4. Before final verification, fetch the destination and rebase onto its tip. When the base changed, run the gates again, because verification on the old base does not cover the rebased tree.
{{if:persona:ship&type:general}}
5. When publication is required, dispatch `ship` once without forked history in the existing worktree. Send the files to publish and a short summary of user intent and implemented design. Add a destination only when it differs from the normal push target. Keep integration and cleanup ownership in the parent, consume Ship's publication evidence, then resume destination integration and cleanup. When the parent's integration advances the remote destination, bring that branch's local checkout to the new tip as the next section describes.
{{end}}
{{if:persona:ship&!type:general}}
5. When publication is required, dispatch `ship` once in the existing worktree. Send the files to publish and a short summary of user intent and implemented design. Add a destination only when it differs from the normal push target. Keep integration and cleanup ownership in the parent, consume Ship's publication evidence, then resume destination integration and cleanup. When the parent's integration advances the remote destination, bring that branch's local checkout to the new tip as the next section describes.
{{end}}
{{if:!persona:ship}}
5. When publication is required, publish the selected files yourself from the existing worktree: commit them whole and push the branch to the destination, adding a destination only when it differs from the normal push target. Keep the commit and the pushed remote ref as publication evidence, then resume destination integration and cleanup. When the parent's integration advances the remote destination, bring that branch's local checkout to the new tip as the next section describes.
{{end}}
6. Consume fresh verification evidence. Run only lifecycle-specific clean-state and destination-containment proofs here.
7. Prove ancestry where applicable with `git merge-base --is-ancestor <commit> <destination>`.
8. Remove the owned worktree once it holds no unpublished work: `git status --porcelain --untracked-files=all` lists nothing in it, and `git rev-list --count HEAD --not --remotes` prints 0, so every commit is on a remote branch and `git worktree add <path> <branch>` restores it. When its job is to integrate, remove it only after integration proof. Before you remove it, check its ignored files: dependency installs, caches, and build output can go, and you move out any other ignored file that you still need. Use `git worktree remove <path>` without force. A check-only worktree is integrated when every path that `git status --porcelain` lists in it is byte-identical to the published commit or to the shared checkout; remove that worktree only with `git worktree remove --force <path>`.

## Update the local checkout

A published change is delivered only when the local checkout of its branch has it.

1. Fetch, then run `git -C <checkout> merge --ff-only <remote>/<branch>`.
2. When Git refuses because the checkout has commits that the remote lacks, merge its branch into your worktree, verify, publish again, and repeat step 1.
3. When Git refuses because uncommitted files are in the way, compare each file that it names with the fetched tip. Run `git restore` on a tracked file that is byte-identical to it, delete an untracked one that is, and merge again.
4. Any other file holds edits that are not yours. Leave the checkout as it is, and tell the person which files have edits that overlap with the published change.

## Stop and result

Remove every worktree you created before you hand off or report. Never pass one to a parent or the person. Keep a worktree only when it holds unpublished work, which is an uncommitted or untracked change or a commit on no remote branch. An agent with a parent then reports the full absolute path, branch, destination, publication state, integration proof, and why it stays. A chat records them in its checkpoint, and tells the person only what is unfinished, in terms of the work.

## Failure and recovery

Missing Bash or Git blocks before mutation. Any uncommitted or untracked change, commit on no remote branch, uncertain owner, publication failure, or missing integration proof of work whose job is to integrate preserves the worktree and branch. Never reset, stash, clean, or use checkout-based recovery, and never force removal of a worktree other than an integrated check-only one. After restart, rediscover the path, branch, and commit, then resume the first incomplete lifecycle step.