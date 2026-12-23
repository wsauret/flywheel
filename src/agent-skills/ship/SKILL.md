---
name: Ship
description: Publish completed repository work through commits and pushes.
delegate: ship
---

# Ship Changes

Publish the selected files from the current execution directory without losing existing edits.

## Input and preflight

Start with the files to publish and a short summary of user intent and implemented design. For a pull request, the caller can also supply its account of what changed from the approved design, the proof that the change works, and what that proof does not cover. Use this method directly or through the Ship subagent. In direct use, take these inputs from the work already completed in the current conversation. In delegated use, take them from the caller's handoff. Neither route needs a prepared commit message.

Verification and review precede publication. This method does not request verification evidence, assess it, or repeat those checks. Integration of newer remote work still happens here. The caller repeats its narrow verification for selected files that integration changes.

{{if:bash}}
Use `commit + push` to the current branch's normal push target by default. From a detached HEAD, the destination is the remote and branch that the caller names. Extra publication instructions are needed only for a user-requested pull request or nondefault destination. Do not ask the user to select the default mode.

Before branch or index mutation:

1. Inspect Git status and the selected files' diffs, including staged changes and untracked files. The supplied file list defines scope; do not discover a different unit from intent or add other paths.
2. Commit each selected file's complete current contents. Do not partially stage files, split the supplied group, or create a worktree.
3. Leave uncommitted edits outside the supplied list untouched; only commits that integration brings in change those files. Never reset, restore, stash, clean, reconstruct, or auto-format files, and never use `--autostash`. Preserve pre-existing staged changes outside the list without including them in this commit.
4. Preflight Bash, Git, current branch, remote, credentials, and push target. Check pull-request tooling only for a requested PR. Work in the current execution directory. The caller owns every worktree, its cleanup, and the update of other checkouts.
5. Fetch the push target. Newer remote work, including commits that change selected files, is integrated after the commit, as Publish describes. It is never a reason to stop or a separate catch-up task.

Missing Bash, Git, credentials, or a push target blocks before mutation. A separate build issue does not block publication; report it separately. When the selected change already has a commit, check whether the destination contains it. Reuse that commit instead of creating a duplicate, including after an interrupted push. Report a selected path with no remaining change rather than inventing work for it.

## Commit

{{ref:commit-contract}}

Write one logical commit message from the intent and design summary plus the selected diffs. The supplied whole-file group is the publication unit. The commit contract's grouping rule does not authorize splitting, regrouping, or rejecting that group. Follow repository-specific message rules when present. Run the repository commit validator when available. Never add assistant attribution or co-author lines.

## Publish

Commit on the current HEAD. When HEAD lacks the fetched push-target tip, integrate it with a plain `git merge <push target>`. Resolve each conflict in the committed files so that both sides' intent survives. When Git refuses because the merge would overwrite an uncommitted file outside the list, leave that file untouched, keep the commit, and return a git problem that names the commit and the file.

Before pushing, compare the selected files at the verified commit with the integrated commit. If integration changed any selected contents, preserve the integrated commit and its checkout. Return a verification problem naming those paths, the checkout and the integrated commit. The parent repeats its narrow verification there and sends the same selection back to finish publication. Continue from that commit without duplicating it. Report the rechecked `destination.revision`, including when it is the merge itself. A newer remote tip with no selected content change needs no recheck.

Push `HEAD` by branch name, as `HEAD:<branch>` when HEAD is detached; require remote evidence before claiming publication. Never build a commit with plumbing such as `commit-tree`, `read-tree`, `merge-tree`, or `update-ref`, and never push a commit id. A rejected push is a stop, not a cue to construct a different commit.

In `branch + PR` mode, create the feature branch before staging when HEAD is detached or the current branch is a base branch. Discover the actual base. Create or update a pull request whose description explains context, decisions, constraints, validation, and review guidance that the diff cannot show. When the caller supplied that account, put it in the description verbatim; it is the caller's account, so do not assess, edit, or verify it. Do not restate the file inventory or invent rationale.

Missing or unauthenticated pull-request tooling can leave a successful branch, commit, and push intact, but report the pull request as unavailable. A push failure preserves the commit and reports the exact recovery command; never force-push without explicit approval.
{{else}}
Without a shell, this method cannot inspect Git, commit, or push. Change nothing and report the work as not published, with the missing shell as the condition that stopped publication.
{{end}}

## Stop and result

Stop after successful push in commit mode or pull-request publication in PR mode. Report final branch, commit and committed paths, push state, pull request URL or state when applicable, and the exact recovery command where needed. The caller fixes forward and does not revert integrated work. Never claim publication without remote evidence.