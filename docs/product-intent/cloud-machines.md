# Cloud Machines Product Intent

This document states the current intended experience for the setup, placement, file landing, recovery, and removal of agents on cloud machines.

## PI-CLOUD-001: One question sets up an AWS account

A person sets up cloud machines once for each AWS account and region by choosing an AWS profile and a region. Before Flywheel creates anything, it shows the account number, the objects that it will create, and the price of a machine hour, and asks once. The same question covers the image of the project (PI-CLOUD-024). When the profile lacks the rights to create them, Flywheel creates nothing and shows the policy that an administrator can grant. The person needs an AWS sign-in only for this setup and for removal.

## PI-CLOUD-002: Each project gets one machine image

A person sets up each project once. Unrelated projects share a prebuilt public Flywheel base that contains no project files. Flywheel builds a private image from the project's current files without a login to its Git host. A setup script installs what the project needs during the build, even when the script is untracked. When a project has none, a model writes one, and the person sees it as an ordinary uncommitted change. Setup refuses a project without Git history or with submodules and says why.

## PI-CLOUD-003: An outdated image is rebuilt in the background

Flywheel rebuilds the image automatically only when the project's setup script, dependency files, or Flywheel build recipe changes, or when AWS loses the image. Image age, file sizes, and commit counts do not trigger a build. Each machine gets the latest files at launch. Until a replacement is ready, agents use the current image if available and repeat setup only for different setup scripts or dependency files. A failed rebuild leaves an available image in use and shows one notice.

## PI-CLOUD-004: One project setting says where agents run

One setting of each project says whether its subagents and workflow agents run on cloud machines or on the project's computer. Cloud machines are the choice once the project's setup is done, until the person changes it. A change applies to agents that start later. The person's own session, and every agent of a headless run, always runs on the project's computer.

## PI-CLOUD-005: Some agents always run on the project's computer

An agent runs on the project's computer, whatever the setting says, when its launch names publication, when its directory is outside the project's repository, or when it repeats the measurement of an experiment. The launching agent can also state that a task needs that computer, for a subagent and for an agent of a workflow. It does so only for work that no cloud machine can do, or when the person asks, and gives that work an agent of its own. Agents get guidance about this choice only while the project's new agents run on cloud machines.

## PI-CLOUD-006: An agent starts from the exact files of its directory

An agent on a cloud machine starts from the files of its work tree as they are at its launch, with uncommitted and new files and without ignored ones. An untracked environment file stays on the project's computer unless the person allowed it, and setup names each one. Later changes in that directory reach the agent only when they conflict with its own.

## PI-CLOUD-007: Workspace tools work the same on a cloud machine

An agent on a cloud machine has the same shell, file, and search tools as on the project's computer, and they act on its machine. The file work and web requests of its scripts run there too. Background commands, watches, Detach, Stop, and waits behave the same, and every client shows them the same way.

## PI-CLOUD-008: Tools of the project's computer stay there

Computer use, local MCP servers, claude.ai connectors, and image generation run on the project's computer, also for an agent on a cloud machine. A picture that such an agent makes appears on its machine at the path that the result names. A local MCP server sees the files of the project's computer, without the agent's unfinished changes.

## PI-CLOUD-009: Commands on a cloud machine find the project's programs

An agent's commands on a cloud machine find the programs that the project's setup script installed and the search programs that Flywheel bounds. They do not see the environment variables or programs of the project's computer.

## PI-CLOUD-010: File changes land before the handoff is accepted

The file changes of an agent on a cloud machine land in its directory on the project's computer as uncommitted changes before its handoff is accepted. The parent, later workflow agents, and Ship then see them as a local agent's changes. Changes also land when the agent is interrupted, is canceled, fails, or ends without a handoff. Until then they are only on its machine. A landing never changes the person's staged files, branches, or commits.

## PI-CLOUD-011: Only file changes come back from a cloud machine

Commits, stashes, branches, and staging that an agent makes on a cloud machine do not come back. Ignored files, empty directories, and command logs are lost with the machine. Before the agent hands off, Flywheel tells it once which commits, branches, stashes, and worktrees would be lost.

## PI-CLOUD-012: A conflicting landing goes back to the agent

When an agent's changes conflict with newer changes in its directory, its handoff is refused and names the files. The newer text stays in the directory. The agent sees both versions between conflict markers on its machine, resolves them, and hands off again, also at its turn budget. Agents that conflict in the same file resolve one after the other, and each holds the others back for two minutes at most. An agent whose changes merge waits for nobody. After three new conflicts, its work counts as work that cannot land. A Resume begins a new count.

## PI-CLOUD-013: Work that cannot land fails and is kept

When an agent's file changes cannot land, its attempt fails and never reads as completed. The result says why, names the files, and names the copy that Flywheel kept of the work. A Resume continues from that copy. When the changes are too large to copy, the largest files exist only on the machine, and the result names them as lost.

## PI-CLOUD-014: A lost machine is replaced from its last capture

When a cloud machine is lost, the agent continues on a new one that holds the last captured state of its files. The agent is told what was restored, how old it is, and what was lost, including each command that was running. After three losses without progress between them, the attempt fails.

## PI-CLOUD-015: A dropped connection or a restart loses no work

When the connection to a cloud machine drops, or Flywheel restarts, updates, or crashes, the machine's commands continue. Flywheel finds each machine again. The agent then receives the output of its commands without a gap and the end of each command once. Flywheel ends each of its machines that no agent uses.

## PI-CLOUD-016: A machine that nobody uses suspends and then ends

When the project's computer sleeps, stops, or loses its connection for five minutes, its cloud machines suspend with their commands. The machine of an interrupted agent suspends too. A suspended machine ends after one hour. The agent later continues on the same machine, or on a new one from the last capture. No machine runs longer than eight hours: an agent that still works continues on a new one.

## PI-CLOUD-017: Cloud machines never depend on the person's AWS sign-in

Cloud machines work while nobody is present. At setup, Flywheel creates an AWS identity for this computer that can only run cloud machines and build their images. It renews its access by itself, so an expired AWS sign-in stops nothing. When AWS refuses that identity, for example because an administrator removed it, the agents that need it fail with the reason. Their captured work is kept, and one notice says how to repair the setup.

## PI-CLOUD-018: A machine that cannot start fails its agent with the reason

When a cloud machine cannot start, Flywheel tries one replacement. If that fails too, the agent fails with the reason that AWS gave. The agent never moves to the project's computer unless the person or the launching agent says so.

## PI-CLOUD-019: An agent can read files of the project's computer that it is told about

An agent on a cloud machine can read a file that exists only on the project's computer at the same path. Its commands can use saved agent outputs, scratch files of the project's sessions, and skill files there too. What the agent writes into a session's scratch folder comes back to the same path. An environment file of a skill stays on the project's computer. A file or a skill over the size limit is refused, and the refusal names the limit.

## PI-CLOUD-020: A Windows computer can use cloud machines

When the project's computer runs Windows, a cloud machine holds the agent's directory at a Linux form of its path. A Windows path in the agent's brief or in a tool call reaches the same file, and clients show the Windows path.

## PI-CLOUD-021: One command shows, controls, and removes cloud machines

One command on every client shows the AWS account, each project's image and its build, and each running machine with its agent and estimated cost. It offers setup, rebuild, the project setting, and removal. A setup argument to the command opens the same place. Removal ends the machines and deletes every object that Flywheel created in the AWS account, and names what it could not delete. Model costs of a session do not include machine costs.

## PI-CLOUD-022: A subagent in its parent's directory shares its machine

A subagent that works in the directory of a parent on a cloud machine uses that machine, so each sees the other's file changes at once. Their changes land together, with the parent's. Before any other child starts, the parent's changes land, so that the child sees them.

## PI-CLOUD-023: A cloud machine holds no login of the person

A cloud machine holds no model login, no AWS credential, and no login to the project's Git host. Flywheel keeps the project's files only on the person's computers and in the person's own AWS account, and never pushes unfinished work to a Git remote.

## PI-CLOUD-024: One confirmation runs the whole setup in the background

Before the one confirmation, a person sees the AWS account, the price, what goes there, and that a model can write or correct the setup script. Untracked environment files stay here unless the person chooses them. Setup then finishes without a session, even after every client closes or Flywheel restarts. A script that is there is built directly. After a failed build, a model corrects the script from the log, with four builds at most. Every client shows the same progress in the Cloud agents surface alone. A setup that stops shows its cause, the log, and a retry.

## PI-CLOUD-025: The model of a setup changes only the setup script

The model that writes or corrects the setup script runs on the project's computer and reads the project's files, but no environment file. If a private file has changed or disappeared since a failed build, Flywheel withholds that log from the model and builds again within the same limit. It changes only the script and commits nothing. A version that the person saves meanwhile stays, and Flywheel builds that one. When only a person can go on, for example because a secret or a right is missing, setup stops and says so.
