# Stacked pull requests

Read this when the base of the pull request is the branch of another pull request.

- **The checks run against the lower branch.** It can be older than the main branch, so a failure can come from a break that the main branch already fixed. The checkout step of the log names the base commit that the job merged. Check whether that commit contains the fix.
- **Fewer checks can run.** A workflow that filters on the main branch does not start for an upper layer. Compare the checks with those of a pull request into the main branch, and report what did not run as unproven, never as passed.
- **A layer can conflict with the main branch while it merges cleanly into its own base.** Test the merge with both.
- **A fix belongs in the lowest layer whose checks need it.** The lower pull request merges first, and its checks never see a commit of an upper layer.
- **Updating a layer moves every layer above it.** Change the other layers only when the person owns them and included them in the work. Otherwise report that the stack needs an update.

When the repository uses a stack tool, update and push with that tool only. Otherwise rebase the lowest layer first. Then move each upper layer from the old head of its base to the new one with `git rebase --onto <new base head> <old base head>`. Prove that the diff of each layer stayed the same, and push each with a lease on its old head.

After a force push, check that the workflows started on the new head. When none did, report it. Closing and reopening the pull request can start them, but it notifies people, so ask first.
