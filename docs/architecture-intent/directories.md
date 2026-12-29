# Directories Architecture Intent

This file states how the account, project, and execution directory authorities divide Flywheel's state and path meaning, and how a project is selected.

## ARCH-DIRECTORIES-001: Each directory authority owns distinct state

The account data root owns account-global state and one entry for each project. A project's data directory owns that project's durable and definitional state. The project root identifies the project, and its work starts there. The execution directory is only where tools and subprocesses operate and where relative paths get their meaning. None substitutes for another: a global path never infers a project, an execution directory never becomes project identity, and project-scoped state and mutations use the data directory only. Project-relative inputs resolve from the project root, never from the process directory or the execution directory.

Because: A starting directory, a Git root, and a tool directory answer different questions, and conflating them fragments stores or sends tools to the wrong package.
Not: Using the starting directory or the Git root as an unconditional project identity.

## ARCH-DIRECTORIES-002: One owner resolves the account home

One owner resolves the account home from the process environment, else from the operating-system account record, and the account data root is the state directory in that home. Every account-global path derives from that one account home, including paths outside the account data root such as the shared agent-skills directory and the directory where the account service clones projects. Workers and subprocesses on the project's computer inherit the account home through the process environment, and no other module reads the home directory itself. A command on a cloud machine runs with that machine's own home.

Because: A redirected home must move every account-global path together, and a second lookup splits account state.

## ARCH-DIRECTORIES-003: Project identity is selected once at the composition boundary

The composition root of a project, and a client for each project that it connects to, selects and canonicalizes its root before any project-scoped log, store, configuration, registry, migration, worker, runtime, or client service starts. After that, the project root and its data directory are injected values. No downstream consumer reads the project-root environment value, searches for a state directory, or derives project identity from the execution directory or from a Git repository. A consumer that needs the repository of a file or directory finds it from that path, and a repository is not a fourth directory authority.
Because: Repeated discovery can disagree with an explicit or interactive selection and lets a nested sandbox escape to an enclosing repository.
Not: Rediscovering the project at each consumer.

## ARCH-DIRECTORIES-004: A project's record is the only remembered project choice

The entries are the sole inventory of projects. Each entry keeps visibility and last use separately for installed and development Flywheel, independent of writes to its identity record. A record names the directory and what recognizes it elsewhere. The entry's name never changes and is the project's identity for every other owner. One owner answers which project a directory is: by the directory itself, then by its path, then by the person's answer. A read creates no entry. A terminal started in the account home, which is no project, opens the project used last in its lane (PI-INTERACTION-069).

Because: A path changes, and a mark inside the project is copied, cloned, and deleted with it.
Not: An identity file in the project or its repository, or a second list of projects.

## ARCH-DIRECTORIES-005: The state directory's exclusion lives outside it

The exclusion of the project state directory from the project's version control lives outside that directory, in the checkout's local exclude configuration. The exclusion is best effort: a failure is logged and never fails a start.

Because: The state belongs to one checkout, and so does the rule that hides it.
Not: Placing a version-control ignore file inside the state directory.

## ARCH-DIRECTORIES-006: The execution owner records its directory

A chat or subagent records its canonical execution directory in its own session metadata when it starts, and a chat records each later move in its conversation where the move takes effect. A chat's current directory derives from that record. A workflow run records its directory in its run settings. Workflow members read the run's directory through immutable membership and keep no copy. Runtime records carry the resolved directory only as a projection for their consumers, and session resource identities such as scratch never change the execution directory.

## ARCH-DIRECTORIES-007: One use-time resolution gives paths their meaning

At each use, one resolver selects the owner's execution directory, else the project root. An agent uses its current directory. The runtime starts a person's shell command in the selected project root, without a client directory override. History uses the directory in effect when each entry ran, whether or not it still exists. Live execution, resume, workers, and children that would start in a missing directory are refused with a message that names it. Resolution never reads the process directory, writes fallback metadata or a fact, or changes project identity.
Because: Where state is stored does not decide what a path means, and a fallback to the process directory would change what recorded relative paths mean after a restart.
Not: Letting resume adopt the current process directory.

## ARCH-DIRECTORIES-008: A child's directory derives from its immediate parent

A workflow or subagent launch inherits the launching agent's effective execution directory unless it names one. A relative selection resolves from that parent directory and an absolute one is accepted. Either must name a directory that exists at the parent's execution environment, where it is canonicalized. An invalid selection is refused before the child is published or started.

## ARCH-DIRECTORIES-009: Clients display the directories the runtime resolved

The workspace snapshot carries the project root that the runtime opened, and every session row and session detail carries the execution directory that the runtime selected. A client displays those values from the protocol and never resolves a directory of its own.

Not: A client that computes a session's directory from its own working directory or configuration.

## ARCH-DIRECTORIES-010: A remote project keeps only terminal state locally

A terminal that opens a project on another machine selects no project on this machine. Its project root and execution directory are one directory under the account data root, keyed by the remote runtime and the project placement. That directory holds only the terminal's own state, such as its log, prompt history, unsent drafts, and restore point.
Because: The project's store, sessions, and tools stay on the machine that serves it.

## ARCH-DIRECTORIES-011: Project identity is not execution containment

Selecting a project root controls Flywheel-owned durable state, project context and the starting directory of a person's shell commands. It never limits the operating-system capabilities of processes, and no document or interface describes project-state isolation as process containment. Restricting process capabilities needs an external containment boundary.

Not: Treating the project root as a security sandbox.

## ARCH-DIRECTORIES-012: One contained-directory authority guards owned trees

One platform-neutral contained-directory authority owns all access to, and filesystem durability of, Flywheel-owned state, auth, package, and session trees and other untrusted owned trees. It validates one path component at a time and rejects links below the directory it opens. It never recurses through a linked target on deletion, and it bounds enumeration by depth, entries, resources, and bytes. It follows only a package link that a person placed in an external skill root, and opens its target as that package's contained directory (ARCH-BOUNDARIES-008). No write passes through the link. Callers never join paths or repeat link checks themselves.
Not: Path-based filesystem calls that create a second containment authority.

## ARCH-DIRECTORIES-013: Containment states each platform's real guarantee

On POSIX, owned-tree containment holds directory handles, operates relative to them without following links, and syncs files and their parent directories. On Windows, it holds resolved paths, rejects every reparse point, rechecks held directory identity, and syncs files only. It accepts a same-user check-to-use race and a bounded fallback when Windows refuses an operation for file sharing. No document or test claims parity.
Because: Windows exposes no handle-relative no-follow operations and no portable directory sync.

## ARCH-DIRECTORIES-014: Account-level override metadata does not own override content

The definition-override baseline manifest lives under the account data root so that one authority can reconcile physical overrides across projects. It records only reconciliation metadata; project override content stays in its project's data directory and global override content stays in its global location.

## ARCH-DIRECTORIES-015: Benchmark trials keep state in the task workspace

A benchmark trial keeps the project root, its data directory, and the execution directory in the workspace that the benchmark harness supplies for that trial. Its settings, persistent processes included, come from the trial's Flywheel config. A trial never runs in the live checkout: its workspace holds a copy of the task's fixture source. That source is a pinned commit limited to an explicit list of paths, the files inside the task, or an empty tree. The trial's store is exported as evidence only after the headless host settles, and that export is a copy, not another durable authority.

## ARCH-DIRECTORIES-016: The agent that makes a worktree owns its lifecycle

A Git worktree changes only execution placement, never directory authorities. The agent that creates or adopts a worktree owns its verification, publication, integration proof, and cleanup, and a child given the worktree owns only its assigned edits and verification. The owner removes it before it hands off or reports, and never passes it on. Only a worktree with unpublished work stays, and the owner records why. A cloud machine keeps no worktree, so the owner there first brings unpublished work into its execution directory. A worktree whose every change matches a published commit or the shared checkout is integrated.

Because: No lost diffs is stronger than unconditional removal.

## ARCH-DIRECTORIES-028: The agent that publishes from a worktree also updates the local checkout

After publication from a worktree, its owner brings the local checkout of the branch to the published tip by a fast-forward. It resolves a refused fast-forward instead of leaving it. It replaces only a file that is byte-identical to the published tip.
Because: A refused update that nobody owned leaves a checkout behind its branch, and a service that restarts from it runs old code.

## ARCH-DIRECTORIES-027: A chat moves through one recorded action

A chat changes its execution directory only through one tool action that is the only call of its message, never a call of a script, and that names an existing directory. The move takes effect for the calls of the next message, and a fork copies it with the conversation. Live consumers read the current directory at each use and never keep a copy taken when the runner started. A move never changes project identity or the project root.
Because: Several calls of one message run together and commit later, so only a message boundary gives each call one directory.
Not: Moving the chat automatically when it creates a worktree.

## ARCH-DIRECTORIES-017: Definition override reconciliation has one authority per datum

Definition overrides reconcile against one authority per datum. A non-bundled definition is an override exactly when it sits at a bundled default's catalog location. Any other definition belongs to the user and is never reconciled. The bundled catalog is the sole authority for shipped defaults. One machine-owned manifest in the account data root is the sole authority for each override's acknowledged default identity. Every identity is a digest of exact file bytes. Conflict and staleness are derived by comparison and never persisted. An unreadable manifest is moved aside with a warning and rebuilt, never blocking a project from opening.
Not: Identity metadata inside override files, or a persisted conflict status field.

## ARCH-DIRECTORIES-018: A benchmark campaign records its source identity

A benchmark campaign records the identity of the Flywheel source that ran each candidate. Its own identity covers its tasks, persona guidance, judge, scoring contract, and trial isolation, but not the rest of the source, so a resume after an unrelated source change continues it. Its report names each source that ran cells. The identity detects a change of source; it does not prove which code one long-lived process loaded.

## ARCH-DIRECTORIES-019: Benchmark fixtures depend only on the public repository

A runnable benchmark fixture depends only on content in the public repository: a commit in its history, files inside the task, or an empty tree.

Because: A contributor runs the benchmarks from a public clone, and a commit that only the maintainer's object store holds makes the fixture fail there.
Not: Commits from before the public history, private folders, or snapshot archives outside the repository.

## ARCH-DIRECTORIES-020: Benchmark records are the public ledger of scored cells

Each benchmark campaign publishes one compact append-only record file in the public repository: every scored cell with its task identity, output, accounting, duration, and source, and each judge's absolute scores of it. It also holds each implementer cell that timed out, each other failed attempt, and each regrade of an implementer cell's stored diff by a changed task grader. Raw trial evidence stays on the machine that ran it. Rankings, rejudging, and regrading read only record files, so every clone reproduces them.

Because: A new model must take its place among stored results without a rerun of older settings.
Not: Publishing results folders, or keeping records private.

## ARCH-DIRECTORIES-021: A ranking pools records by task content and scoring contract

A benchmark ranking pools every recorded cell whose task content matches the current corpus and that one named judge scored under the current scoring contract. An implementer cell whose task changed only in grading pools through its grade by the current grader, never through the grade it recorded. It ranks a role on absolute per-cell measures only; pairwise preference stays in campaign reports. It reports every record it does not pool with the reason, and never drops one silently.

## ARCH-DIRECTORIES-022: A ranking reads one suite per role and counts a timeout as a failure

Each benchmarked persona ranks on one committed suite: its whole catalog corpus, unless the ranking names a narrower list. A cell of another task is reported as not pooled. A committed rule over pilot results commits each implementer task as ranked or floor. A task ranks only after an audit records each failure that separates settings as behavioral, not an unstated interface or a harness fault. Ranked tasks set quality, cost, and latency; floor tasks only check. A timed-out implementer cell ranks as a failed attempt at the time limit. Other failed attempts are listed to retry.

Because: A failure that a ranking leaves out flatters the setting that failed.
Not: Coverage against every catalog task, or a timed-out cell that is retried until it passes.

## ARCH-DIRECTORIES-023: Each benchmarked role has a results page generated from its records

Each benchmarked role has one committed results page generated from the record files alone: its rankings, every recorded cell by task and setting, per-setting totals, coverage gaps, and the campaigns behind it. Every command that appends records regenerates the pages it affects, and lint fails a page that differs from the records.

Because: Results that a reader must rebuild by hand from raw records are results nobody reads.
Not: A hand-maintained results table, which drifts from the records.

## ARCH-DIRECTORIES-024: An implementer cell scores the core checks of the change

Each hidden check of an implementer task is committed as core, serious, or edge. A cell's quality is the share of the task's new core and serious checks that pass, where each existing test the patch breaks adds one failed check. A passing existing test earns nothing. On a floor task, only failed core and serious checks count, as deductions. Edge checks are reported apart and never enter quality or the filters.

Because: A score that one missed edge case zeroes, or that unchanged tests inflate, ranks settings on test trivia instead of working code.
Not: One pass-or-fail grade per task, or the plain share of every test the task runs.

## ARCH-DIRECTORIES-025: A ranking states its confidence and names a default only on a held lead

A ranking states a 90% interval for each setting's quality and score, from resampled tasks and repeats, and the chance that each setting beats the next. It names one setting for a role only when that setting's quality lead holds at 90% confidence. Otherwise it names the best-scoring setting among those tied for the top quality.

Because: A default chosen on a gap that resampling reverses is a coin flip presented as evidence.
Not: Ordering every setting by its point score alone.

## ARCH-DIRECTORIES-026: An implementer cell carries a calibrated judged quality

An implementer cell also carries a judged quality score, from typed findings that a judge reports in its diff. A judge's score enters the ranking only after it passes committed calibration: seeded control defects and agreement with reviewer labels. Implementer quality is then the equal-weight mean of test quality and judged quality.

Because: Hidden tests cannot see needless code, wrong abstractions, or broken conventions, and an uncalibrated judge ranks on its own bias.
Not: A holistic score without stated findings.

## ARCH-DIRECTORIES-029: An agent's directory has one path on both computers

An agent's execution directory and the session folders have the same absolute path on its cloud machine as on the project's computer. For a project on Windows, one owner maps each path to one Linux form and back. Recorded facts, handoffs, and messages hold only the path of the project's computer.
Because: Briefs, results, and history name absolute paths that another agent or a later run reads somewhere else.

## ARCH-DIRECTORIES-030: Unfinished work reaches no remote of the project

Flywheel never pushes a commit, branch, or ref that it made to move an agent's work to a remote of the project. That work travels only over the connection of its cloud machine or through Flywheel's private store in the person's cloud account.

## ARCH-DIRECTORIES-031: The choice of a cloud account is account authority

The account configuration on this computer holds the confirmed global AWS destination and the choices for each project. The key is the lasting name in its record: the original path, or the entry name if another project has that path. A folder rename keeps the choice. Only the person chooses a destination. A project that follows the global setting uses its original account and region while they match the active default. Project content never sets these choices, and copying a project never copies an exception or permission to send an environment file.
Because: A cloned repository must not choose the account that pays for its agents or receives its files.

## ARCH-DIRECTORIES-040: A project's data is where a rename can bring it

A headless run can name its project's data directory. Otherwise it is the project's entry, when the entry holds the store or the account chose the entries and the project root is on the same disk. Else it is the state directory in the project root. After that choice, a proven build moves a project's data at its open, by rename, before any reader and under the exclusive state lease. A file that earlier releases refuse takes its place. What cannot be renamed stays and works there, and the next open tries again.
Because: A copy takes minutes and the space twice, and only the person can give up the way back to an earlier release.
Not: A copy between disks, a place chosen for each project, or a move that starts by itself.

## ARCH-DIRECTORIES-041: Chats in a second store join as whole histories

When the entry holds the store and the project root holds another one, each history that only the other store has is copied whole, with its facts unchanged. A history that both hold keeps the entry's version, and a store with more of it stays as a file. The file that earlier releases refuse comes back last, so a cut join runs again at the next open. A store that the repository tracks is never read or changed.
Because: An earlier release or a container cannot reach the entry, and its chats belong to the project.
Not: Merging two versions of one history, which gives its facts an order that never happened.
