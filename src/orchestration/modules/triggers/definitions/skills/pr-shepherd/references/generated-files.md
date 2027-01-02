# Conflicts in generated files

Read this when the pull request commits generated output, such as a schema, a lockfile, or a client, and it conflicts or a freshness check fails.

A freshness check can fail without a text conflict, because the base changed the generator or its inputs. When GitHub reports a conflict, it cannot build the merge commit, so most checks do not start. Few checks on a new head can mean a conflict and not a broken workflow.

1. Record the old merge base, and keep a backup branch of the head.
2. Update the branch from the base. For a generated file, take the base's version, then run the project's generator on the merged sources. Resolve files that people write by hand.
3. Tests that pin counts or snapshots of the output conflict too. Set each to the base's value plus this change's own difference, and run the test.
4. Prove that the handwritten part of the change stayed the same: compare its diff against the old merge base with its diff against the new one.
5. Run the checks of the package and of each consumer of the output.

To undo a file to its state before this change, restore it from the merge base. The current tip of the base can hold newer work that does not fit the branch.
