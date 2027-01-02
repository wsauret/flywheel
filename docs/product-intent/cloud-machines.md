# Cloud Machines Product Intent

This document states the current intended experience for the setup, placement, file landing, recovery, and removal of agents on cloud machines.

## PI-CLOUD-001: One question sets up an AWS account

Choose an AWS profile and region once. Flywheel shows the account number, the count of new AWS resources with their names on request, the lowest hourly price, and the scope before creating anything. The scope is each project that the person opens, which is automatic setup and is selected initially, or only this project. One confirmation covers account and image setup. Until the person confirms automatic setup, no other project is enrolled. If permissions are missing, Flywheel creates nothing and shows the required policy. Only account setup and removal need AWS sign-in to manage cloud machines.

## PI-CLOUD-002: Each project gets one machine image

Automatic setup prepares new and existing projects as the person opens them, never by scanning history. Explicit project choices take precedence. Projects share a public Flywheel base with no project files. Flywheel builds a private image from current files without a Git host login. The build runs the project's setup script, tracked or not. A model writes a missing script as an uncommitted change. Setup refuses projects without Git history or with submodules and explains why.

## PI-CLOUD-003: An outdated image is rebuilt in the background

Flywheel rebuilds the image automatically only when the setup script, dependency files, or build recipe changes, or when AWS loses the image. Changed instructions or skills trigger a setup assessment, not a rebuild by themselves. Image age, file sizes, and commit counts do not trigger a build. Each machine gets the latest files at launch. Until a replacement is ready, agents use the current image if available and repeat setup only for different setup scripts or dependency files. A failed rebuild leaves an available image in use and shows one notice.

## PI-CLOUD-004: One project setting says where agents run

Agents start here until the first image is ready. Eligible new agents then use cloud machines. A project follows automatic setup or has its own choice. Turned off, it stays here. Turned on again, it follows automatic setup with the same account and region. Turning off automatic setup returns followers here without changing own choices or deleting images. Changes apply to later launches. Headless agents stay on the project computer. On a managed AWS host, the main chat also uses cloud machines for eligible workspace tools when cloud agents are on. Elsewhere its tools stay on the project computer.

## PI-CLOUD-005: Some agents always run on the project's computer

An agent runs on the project's computer, whatever the setting says, when its launch names publication, when its directory is outside the project's repository, or when it repeats the measurement of an experiment. The launching agent can also state that a task needs that computer, for a subagent and for an agent of a workflow. It does so only for work that no cloud machine can do, or when the person asks. A cloud agent can send just one command instead. Agents get guidance about this choice only while the project's new agents run on cloud machines.

## PI-CLOUD-006: An agent starts from the exact files of its directory

An agent on a cloud machine starts from the files of its work tree as they are at its launch, with uncommitted and new files and without ignored ones. An untracked environment file stays on the project's computer unless the person allowed it, and setup names each one. Later changes in that directory reach the agent only when they conflict with its own.

## PI-CLOUD-007: Workspace tools work the same on a cloud machine

An agent on a cloud machine has the same shell, file, and search tools as on the project's computer, and they act on its machine. The file work and web requests of its scripts run there too. Background commands, watches, Detach, Stop, and waits behave the same, and every client shows them the same way. A cloud agent can explicitly run one shell command on the project's computer with its usual permissions. Flywheel shows where it ran, uses only the named input and output files for transfer, and never retries it on another machine.

## PI-CLOUD-008: Tools of the project's computer stay there

Computer use, local MCP servers, claude.ai connectors, and image generation run on the project's computer, also for an agent on a cloud machine. A picture that such an agent makes appears on its machine at the path that the result names. A local MCP server sees the files of the project's computer, without the agent's unfinished changes.

## PI-CLOUD-009: Commands on a cloud machine find the project's programs

An agent's commands on a cloud machine find the programs that the project's setup script installed and the search programs that Flywheel bounds. They receive the project credentials that setup identifies, not the rest of the project's computer environment.

## PI-CLOUD-010: File changes land before the handoff is accepted

The file changes of an agent on a cloud machine land in its directory on the project's computer as uncommitted changes before its handoff is accepted. The parent, later workflow agents, and Ship then see them as a local agent's changes. Changes also land when the agent is interrupted and waits for a Resume, is canceled, fails, or ends without a handoff. Until then they are only on its machine. A landing never changes the person's staged files, branches, or commits.

## PI-CLOUD-011: Only file changes come back from a cloud machine

Commits, stashes, branches, and staging that an agent makes on a cloud machine do not come back. Ignored files, empty directories, and command logs are lost with the machine. Before the agent hands off, Flywheel tells it once which commits, branches, stashes, and worktrees would be lost.

## PI-CLOUD-012: A conflicting landing goes back to the agent

When an agent's changes conflict with newer changes in its directory, its handoff is refused and names the files. The newer text stays in the directory. The agent sees both versions between conflict markers on its machine, resolves them, and hands off again, also at its turn budget. Agents that conflict in the same file resolve one after the other, and each holds the others back for two minutes at most. An agent whose changes merge waits for nobody. After three new conflicts, its work counts as work that cannot land. A Resume begins a new count.

## PI-CLOUD-013: Work that cannot land fails and is kept

When an agent's file changes cannot land, its attempt fails and never reads as completed. The result says why, names the files, and names the copy that Flywheel kept of the work. A Resume continues from that copy. When the changes are too large to copy, the largest files exist only on the machine, and the result names them as lost.

## PI-CLOUD-014: A lost machine is replaced from its last capture

When a cloud machine is lost, the agent continues on a new one that holds the last captured state of its files. The agent is told what was restored, how old it is, and what was lost, including each command that was running. After three losses without progress between them, the attempt fails.

## PI-CLOUD-015: A dropped connection or a restart loses no work

After a disconnection, restart, update or crash, Flywheel reconnects to surviving machines without repeating commands. This also applies when the same project opens in the other build on this computer, installed or dev. Running work, pauses and waits follow the same rules as local agents. Each agent receives uninterrupted output and one completion per command. If ownership cannot be verified, Flywheel keeps the saved work and explains how to retry. Flywheel ends its unused machines.

## PI-CLOUD-016: A machine that nobody uses suspends and then ends

When the project's computer sleeps, stops, or loses its connection for five minutes, its cloud machines suspend with their commands. The machine of an interrupted agent suspends too. A suspended machine ends after one hour. The agent later continues on the same machine, or on a new one from the last capture. No machine runs longer than eight hours: an agent that still works continues on a new one.

## PI-CLOUD-017: Running cloud machines does not require a personal AWS sign-in

At setup, Flywheel creates an AWS identity for this computer that can only run cloud machines and build their images. It renews access unattended. An expired personal sign-in affects only commands that use it. An unfinished agent uses its original setup even after a switch between installed and dev builds. If AWS refuses that identity, affected agents keep their captured work and report the reason and which setup needs repair.

## PI-CLOUD-018: A machine that cannot start fails its agent with the reason

When a cloud machine cannot start, Flywheel tries one replacement. If that fails too, the agent fails with the reason that AWS gave. While AWS cannot be reached, the agent waits and no attempt counts. The agent never moves to the project's computer unless the person or the launching agent says so.

## PI-CLOUD-019: An agent can read files of the project's computer that it is told about

An agent on a cloud machine can read a file that exists only on the project's computer at the same path. Its commands can use saved agent outputs, scratch files of the project's sessions, and skill files there too. What the agent writes into a session's scratch folder comes back to the same path. An environment file of a skill stays on the project's computer. A file or a skill over the size limit is refused, and the refusal names the limit.

## PI-CLOUD-020: A Windows computer can use cloud machines

When the project's computer runs Windows, a cloud machine holds the agent's directory at a Linux form of its path. A Windows path in the agent's brief or in a tool call reaches the same file, and clients show the Windows path.

## PI-CLOUD-021: One command shows, controls, and removes cloud machines

One command on every client shows the AWS account, each project's image and its build, and each running machine with its agent and estimated cost. It offers setup, rebuild, the project setting, and removal. A setup argument to the command opens the same place. Removal ends workers and deletes only Cloud agents resources in scope, reports anything left, and preserves remote hosts and their disks. Model costs of a session do not include machine costs.

## PI-CLOUD-022: A subagent in its parent's directory shares its machine

Direct children of the main chat get independent placement. They see its saved edits, and the chat sees their returned changes. A nested subagent that works in the directory of a parent on a cloud machine uses that machine, so each sees the other's file changes at once. Their changes land together, with the parent's. Before any other child starts, the parent's changes land, so that the child sees them.

## PI-CLOUD-023: A cloud machine receives the project credentials its tools need

Each new machine automatically receives current credentials for the project tools that setup identifies. Credential delivery happens after setup, outside the image. It gets no model, MCP, Flywheel infrastructure or Git login. Flywheel keeps the project's files only on the person's computers and in the person's own AWS account, and never pushes unfinished work to a Git remote.

## PI-CLOUD-024: One confirmation runs the whole setup in the background

Confirmation explains the AWS account, cost, uploads, model edits to the setup script and automatic delivery of project credentials. Automatic setup extends these permissions to other projects the person opens. Untracked environment files need separate permission per project. Setup runs without a chat and continues after clients close or Flywheel restarts. At setup and explicit rebuild, a model checks which programs and access the project needs, even with an existing script. It corrects build failures from the log, with four builds at most. Only the Cloud agents panel shows progress, failure details, logs, and retry.

## PI-CLOUD-025: The model of a setup changes only the setup script

The setup model runs on the project's computer. It uses working agents' project and global instructions, skills, project memory and MCP descriptions, without their conversations, roles or tasks. It reads project files but no environment file, installs and checks required tools through the script, and identifies credentials by name without seeing values. If private files changed or disappeared since a failed build, Flywheel withholds that log and builds again within the same limit. The model changes only the script, keeps concurrent saves and commits nothing. Setup reports unmet needs.

## PI-CLOUD-026: A cloud machine that runs out of memory says so

When commands use up the memory of a cloud machine, Linux ends some of their processes, and the machine continues with the agent's files. The agent learns it with its next result, with the memory that the machine has. When a machine is lost, the agent also learns the highest memory use that the machine had reported. The Cloud agents command names the memory of a machine only when it ran out or its highest use came near the limit.

## PI-CLOUD-027: Cloud agents use project tools without extra permissions

Cloud setup covers the tools and credentials a project needs, including new needs found later. The person maintains no list and grants no extra permission. Flywheel reports unavailable access. The person can inspect sources and purpose without seeing values. A change applies to new machines. Existing machines keep what they received until they end.
