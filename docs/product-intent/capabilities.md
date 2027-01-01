# Capabilities Product Intent

This document states the current intended experience for optional modules and agent types, what turning one off removes, and the development module.

## PI-CAP-001: Capabilities are modular and uniform

Every optional capability is one module that a user can turn off. A module adds the same tools, commands, command-line verbs, views, and notices to every client. Turning a module off removes its contributions everywhere. It keeps the module's saved data, viewable history, and settings, which stay inactive until the module is on again. A module change applies at once in every client without a restart. Work already started finishes and can still be stopped or deleted. An off module's refusals and omissions name the module and say to turn it on in Settings or in Flywheel's configuration file.

## PI-CAP-021: Agents read only guidance that they can follow

When a module or agent type is off, or Workflows is Off, no Flywheel instruction, tool text, skill, agent role, reminder, or tool result mentions it or asks for work that only it can do. Text that needs it says what to do without it, or is absent. Refusals and stop statements still name it. A running agent keeps instructions shared across its session and is told once what it lost. Agent roles keep their remaining tools. A command rule that needs a skill applies only while it is available. Text that people or repositories wrote is unchanged.

## PI-CAP-036: A person can turn off sections of the built-in instructions

On every client, Settings can turn off nine sections of Flywheel's built-in instructions: Commit and push, Worktrees, Finish without asking, Working method, Elegant design, Comments and documents, Logging, Reply style, and Model tuning. While a person highlights a switch, a preview shows the exact text that it turns on and off. Every section is on by default, also one that a newer release adds. One control turns every section on again. Any other section has no such switch, and Flywheel says why. No switch, preset, or button turns all sections off at once.

## PI-CAP-037: Turning an instruction section off removes only its text

Turning an instruction section off removes its text from the instructions of sessions and of the agents that they start, and never removes a tool. Turning Commit and push off also turns Worktrees off. A choice applies to the whole account from each session's next message, and agents that already run keep their instructions. What Flywheel promises about its agents' methods holds for the sections that are on. Text that a person or a repository wrote always applies.

## PI-CAP-022: A person can turn off agent types

A person can turn off single agent types in Flywheel's configuration file: the general agent, or an agent role such as the advisor or the reviewers. Every type is on unless the file names it, and a role that is off turns off the roles under it. A type that is off is unavailable everywhere: no agent can dispatch it, no workflow runs an agent as it, and the model settings omit its role. A refusal names the type and says how to turn it on. The change needs no restart, and a model saved for a role stays saved.

## PI-CAP-023: Subagent dispatch is offered only while an agent type is on

While a person has every agent type turned off, no agent is offered subagent dispatch. Workflows still run their own agents.

## PI-CAP-017: Flywheel's own tooling is the development module

Flywheel's own tooling is the development module. In a source run it is one module like any other, and released builds do not contain it.

## PI-CAP-018: A module that builds on another is off while that module is off

A module that builds on another, such as Workflows on Skills, is off while that module is off, and Settings says which module to turn on first. Turning that module on again restores the person's choice.

## PI-CAP-019: Workflows has one Off, Ask, or On setting

Workflows has one setting with the values Off, Ask, and On. Ask needs Ask User on, but On does not.

## PI-CAP-002: Modules keep their default unless the person changes them

Every module is on by default except Google Antigravity, which stays off until the person turns it on (PI-MODEL-096). Only turning on Google Antigravity, or turning off every module at once, asks for confirmation. The configuration file records only changes from each module's default, so a module that a newer release adds gets its own default. Full and Reset leave a default-off module off. An invalid module selection follows PI-INTERACTION-076: Flywheel keeps the last valid selection, or the default selection when no selection was ever valid.

## PI-CAP-003: An HTTP MCP server can use Claude as its client

Flywheel is the MCP client of a server by default, but an HTTP server can use Claude as its client instead. Flywheel chooses Claude for known servers that accept only approved apps that include Claude, and a person's choice for any HTTP server wins. Such a server connects through the Claude engine that ships with Flywheel, needs no Claude sign-in, and gives its tools to every provider. Its row and its sign-in action say that it connects through Claude and why.

## PI-CAP-014: MCP connections have explicit scope and account identity

Users can manage global MCP servers and project-specific definitions and enabled-state overrides on every client, and can describe a server in one line that agents read when they choose tools. Project-specific choices are private to the user's account. Distinct server names can use separate accounts at the same endpoint, and the same name and URL share one sign-in across projects. Removing a server keeps its sign-in.

## PI-CAP-015: A project MCP definition takes precedence over the global one

A project definition replaces a global definition of the same name, and an enabled-state override keeps the global connection details. Removal names its scope. Removing a global server also removes its project overrides but keeps full project definitions. Removing a project definition can reveal the global definition.

## PI-CAP-016: A failed MCP connection can be repaired from every client

A server that failed to connect can be reconnected from every client without a change to its configuration or to other servers. Removing or disabling a connection clears its attention warning. When Flywheel's own sign-in fails because the server allows no client registration, the error names the choice of Claude as the client.

## PI-CAP-020: The person's claude.ai connectors can reach every model

When the person turns on claude.ai connectors, which are off by default, the connectors of the profile's Claude logins appear as MCP servers on every client and reach every provider, headless runs included. A setup token gives no connectors. Connectors from several logins appear once by name, and each call runs on a login that has the connector. Flywheel reads connector tools through the Claude engine and never reads the Claude sign-in token, and the person manages connectors on claude.ai. A connector whose tools Flywheel cannot read fails with that reason, and the others still work.

## PI-CAP-024: A person can build and iterate on a claude.ai artifact

With a Claude sign-in other than a setup token, a person can ask Flywheel to build a claude.ai artifact. Flywheel's agent writes the page, publishes it privately to the person's account, and revises it at the same link from comments on the page or feedback in the session. It replies to and resolves the threads that the person sends to Claude. Flywheel offers an artifact when a design settles or a report finishes, and never publishes on its own.

## PI-CAP-025: Computer use controls open apps

From any client, an agent with Computer use can inspect and operate open apps on the computer serving the project. It takes one action at a time, and each action shows it what changed in the window before it chooses the next one. It works in the background unless the person explicitly requests foreground interaction. If an operation is unavailable, the agent explains why and what the person can do.

## PI-CAP-026: Computer use explains desktop access

The Computer use setting explains that agents can control apps across projects and send app content and unmasked screenshots to model providers. Session history can retain this content.

## PI-CAP-027: Code mode includes native tools

With Code mode on, an agent can use its permitted tools directly or from a script. A tool that must hold or end the turn, stand alone in its message, or return its text whole, such as a skill, works only directly. Its refusal in a script says so. A script can also read and write exact file content, find files by pattern and make web requests, with the same permissions. An agent permitted to apply patches can also make structured replacements from scripts. Turning Code mode off leaves direct use unchanged.

## PI-CAP-028: Code mode remembers values on a branch

Top-level variables, functions and classes of a script stay available to later scripts on the current branch, also after a script that fails with an error. Values that a script puts on the global object stay available the same way, by their own names. Scripts can also save, load and delete small JSON values. Both survive compaction and resume. A fork of a session inherits them at its fork point and changes them independently. Other sessions start empty. Scripts of one request run in call order, and each sees the values of the one before.

## PI-CAP-032: A script result names the values that were not kept

A script that is interrupted, times out, or ends in the background saves nothing, and its result says so. A variable that holds a recognized secret or a web response is never kept. When the values of a branch exceed their limit, the variables that scripts used least recently are dropped. The result names each variable that was not kept, except a web response, and says why. A later script that uses such a variable is refused before it starts, with the same reason, until a script declares it again.

## PI-CAP-033: An update can reset script variables

An update that changes the script engine can reset script variables. The next script result names the variables that were lost. When an update adds a function that scripts can call, a saved variable of the same name gives way to it, and the next script result names that variable. Small JSON values that a script saved are kept.

## PI-CAP-034: Long scripts continue in the background

A script that runs longer than the foreground limit continues in the background while the agent goes on, and its result reaches the agent when it ends. An agent can also start a script there. A script that only waits does not delay the scripts of other sessions.

## PI-CAP-035: A script takes multi-line text from an input block

An agent can put multi-line text before a script and use it in the script without escaping. A block that is not closed, or a name used twice, is reported before the script starts.

## PI-CAP-029: Scripts can inspect callable tools

A script can inspect the input and result types of every tool it can call. Discovery lists only tools available to that agent. Searching one external server also returns the instructions that the server gives for its tools.

## PI-CAP-030: An agent can make a picture

With the Image generation module on, an agent can create a picture from a description, or from a description and up to five reference pictures. The picture is saved as a file at the path that the agent names, and the agent sees it. An existing file is never replaced. The module is on by default and serves sessions on every model. While no connected account can make pictures, the capability is unavailable and gives its reason.

## PI-CAP-031: Pictures are made on request and checked

An agent makes a picture when the person asks for one or gives a task that includes pictures. When a picture would only help, the agent asks first. It checks each result against the request and corrects one thing at a time. For several pictures or many tries, it works in a subagent and returns only the chosen files.

## PI-CAP-004: Headless runs reach the same MCP servers

A headless session, the agents of its workflows, its subagents, and a direct headless task can use the project's enabled MCP servers, as an interactive session can. Each run waits for the servers to connect before its first request, but never longer than the connection deadline. A server that needs a sign-in or fails to connect does not stop the run, which names that server on standard error with the command that repairs it. The servers the run starts stop when the run ends.

## PI-CAP-005: Full and Minimal presets set every module at once

Settings offers Full and Minimal under Presets & reset. Full turns every module on except a default-off module, which it leaves off, and sets Workflows to On. Minimal turns every module off.

## PI-CAP-006: Empty capability selections are allowed and named

A person can turn off every provider, or every tool, including all shell, file, and discovery tools. Flywheel accepts that selection, keeps working where it can, and, when no provider or no tool remains, shows a warning that names the empty capability. The warning never changes the selection.

## PI-CAP-007: Turning Usage off keeps accounting and paid-use permission

Turning Usage off also stops its background usage checks and threshold notices. It does not change model access, routing, or paid-use questions, and it keeps the person's thresholds. Flywheel keeps recording model requests while Usage is off, so Usage shows that activity when it is on again.

## PI-CAP-008: A broken module view does not break the client

When one module's part of a screen (its status line, panel, view, or badge) fails to draw, only that piece disappears. The composer, the transcript, and every other module keep working, and one notice names the module that failed.

## PI-CAP-009: Doctor reports each enabled module separately

The doctor command reports, in its own section, the health of each enabled module that has a health check, and says when a section needs the person to act. A check that fails is reported in its section and does not stop the other checks. A module that is off adds no section. The report opens in its own view on every client and stays until the person closes it. Sections that need the person come first.

## PI-CAP-010: Agent file changes carry Git AI attribution

Git AI attribution is a setting, not a module. With it on, Git AI attributes each file change an agent makes through its file or shell tools to that agent, and changes the person made before it stay attributed to the person. The attribution comes from the request that made the change, as captured when that request started, so a later settings or profile change does not relabel it. Changes from a cloud machine are attributed when they land, to the agent's latest request before the landing.

## PI-CAP-013: A project opens in either a source run or the installed Flywheel, not both

A project that a source run serves cannot open in the installed Flywheel at the same time, and the reverse. The refusal names the other Flywheel and its process, so the person can close the project there or open it from there.

## PI-CAP-038: An agent builds pages without a Claude sign-in

Without a Claude sign-in that can publish, a person can still ask for an interactive page. The agent builds it, links it in the reply, and revises it from feedback in the session.
