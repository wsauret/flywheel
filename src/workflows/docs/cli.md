# Flywheel command line reference

This file is generated from the command definitions. Run `bun run docs:generate` to update it.

## Usage

```text
flywheel [options]
flywheel --session-id <id> [--project-root <dir>]
flywheel <subcommand> [args]
flywheel --headless [--acp] [--unattended] [--disable-tool <name>]... [--auth-profile <profile>] [--auth-snapshot <absolute-path>]
flywheel --headless --task <text> [--system-prompt <text>] [--model <id|tier>] [--effort <level>] [--disable-tool <name>]... [--auth-profile <profile>] [--auth-snapshot <absolute-path>] [--deadline-seconds <seconds>] [--jsonl]
```

Running flywheel with no arguments starts the interactive TUI. An explicit --project-root or FLYWHEEL_PROJECT_ROOT wins. Then the nearest directory wins, up to the Git root, that this machine knows as a project or that has a .flywheel directory. Otherwise, an interactive terminal chooses between the nearest Git root and starting directory before project services start, and later launches find that project again. Silent and headless invocations use the same precedence, then silently use the nearest Git root or current directory. The account home is a project only when --project-root or FLYWHEEL_PROJECT_ROOT names it. Started in the account home, the interactive TUI opens the project used last on this machine, and headless and web runs refuse. A terminal paired with another machine also offers that machine's projects when it asks. Account-global settings live in ~/.flywheel/flywheel.toml. Each project has one data folder for its sessions, memory, skills, and logs: its folder in ~/.flywheel/projects/, or the .flywheel folder of the project. The Project data setting says where, and /projects shows the place of each project.

## Options

| Option | Description |
| --- | --- |
| `-h, --help` | Show this help and exit. |
| `-v, --version` | Print the Flywheel version and exit. |
| `--project-root <dir>` | Folder of the project. Overrides FLYWHEEL_PROJECT_ROOT, the search for a known project, and interactive or silent fallback selection. |
| `--project-data <dir>` | Data folder of a headless run that hosts its own session (--task, --unattended, --disable-tool, or --auth-snapshot), or of a command that reads stored project data, such as 'flywheel events search' on exported evidence. The run keeps the project's sessions, memory, settings, and logs only there, and makes the folder when it is missing. Overrides FLYWHEEL_PROJECT_DATA. |
| `--remote` | Choose a project on a machine this terminal is paired with, and open it through the relay. Set up a machine with 'flywheel remote machines setup'. |
| `--session-id <id>, --session <id>` | Open an existing session as the first terminal tab. Use the full 12-digit hexadecimal ID from 'flywheel sessions list' or /status. In the terminal, press Ctrl+S, select a session, then press Ctrl+Y to copy its ID. Opening a session does not resume paused work. If the selected project has no matching session, Flywheel exits with status 1 without creating one. Not for --headless. |
| `--print-logs` | Mirror structured logs to stderr. While the TUI draws on the terminal, only a redirected stderr gets them. |
| `--headless` | Run without the TUI for CI/automation: `flywheel --headless [--acp] [--unattended] [--disable-tool <name>]... [--auth-profile <profile>] [--auth-snapshot <absolute-path>]` (Session over Agent Client Protocol v1) or `flywheel --headless --task <text> [--system-prompt <text>] [--model <id\|tier>] [--effort <level>] [--disable-tool <name>]... [--auth-profile <profile>] [--auth-snapshot <absolute-path>] [--deadline-seconds <seconds>] [--jsonl]` (Direct Task) |
| `--task <text>` | Run one direct headless task through the shared production runner. |
| `--deadline-seconds <n>` | Positive finite deadline in seconds for --task. |
| `--system-prompt <text>` | Replace the full direct-task system prompt. The override is recorded in session request-audit history and is not secret input. |
| `--model <id>` | Run a direct headless task on this model instead of the model of the Main agent role. |
| `--effort <level>` | Reasoning effort for --model. |
| `--disable-tool <name>` | Disable one active first-party tool for a headless session or direct task. |
| `--auth-profile <profile>` | Select the auth profile for a headless session or direct task. |
| `--acp` | Optional: a headless session always speaks Agent Client Protocol version 1 on standard input and output. |
| `--unattended` | Run one prompt in an unattended headless session. Omit publication and communication guidance. Omit ask_user and skills that need a person. Do not wait for a spent usage limit. |
| `--auth-snapshot <path>` | Consume a matching one-use auth snapshot from a trusted source. |
| `--jsonl` | With --task, write versioned JSONL progress and terminal records. |
| `--allow-persistent-processes` | Allow tools to start processes that survive this invocation. |

## Examples

```text
flywheel sessions list
flywheel --session-id 0123456789ab
flywheel sessions list --project-root ./my-project --json
flywheel --project-root ./my-project --session-id 0123456789ab
flywheel events search --errors --latest
flywheel auth login --copilot
```

## Subcommands

Run `flywheel <subcommand> --help` for the details of one subcommand.

### `flywheel auth`

| Command | Description |
| --- | --- |
| `flywheel auth login` | Choose a model provider and sign in. |
| `flywheel auth login --<provider>` | Sign in to one provider, such as --copilot. |
| `flywheel auth login --provider <id>` | Sign in to a [custom_providers] entry. |
| `flywheel auth status` | Show the sign-in status of every provider. |
| `flywheel auth logout` | Choose a provider and remove its credentials. |
| `flywheel auth logout --<provider>` | Remove one provider's credentials. |
| `flywheel auth logout --provider <id>` | Remove a [custom_providers] entry's credentials. |
| `flywheel auth add-server <address> [--id <id>]` | Add an OpenAI-compatible server, such as Ollama or a company gateway. It asks for the API key when the server wants one. |
| `flywheel auth remove-server <id>` | Remove a server from flywheel.toml. Sign out first when it has a key. |

### `flywheel serve`

| Command | Description |
| --- | --- |
| `flywheel serve [install\|uninstall]` | Run or manage the account service. |

### `flywheel web`

| Command | Description |
| --- | --- |
| `flywheel web` | Open this project's sessions in the local browser. |

### `flywheel kill`

| Command | Description |
| --- | --- |
| `flywheel kill [all] [installed\|dev] [--dry-run]` | Stop every Flywheel process of this account home, or with 'all' every one on this machine. The hard reset, for a runtime nothing else will end. |

### `flywheel font`

| Command | Description |
| --- | --- |
| `flywheel font status` | Show the Monaspace Argon install status. |
| `flywheel font install` | Install the bundled Monaspace Argon font. |
| `flywheel font dismiss` | Hide the Flywheel font tip. |
| `flywheel font reset` | Show the Flywheel font tip again. |

### `flywheel sessions`

| Command | Description |
| --- | --- |
| `flywheel sessions list [--json]` | List open and closed sessions in this local project with full IDs, groups, last activity times and titles. Use --json for one JSON array. |

### `flywheel events`

| Command | Description |
| --- | --- |
| `flywheel events search [pattern]` | Search this workspace's typed session facts. |
| `flywheel events evidence --session <id>` | Read durable execution evidence as JSON. |
| `flywheel events maintain` | Compact and maintain the workspace event store. |

### `flywheel update`

| Command | Description |
| --- | --- |
| `flywheel update` | Check for a newer Flywheel and install it. |

### `flywheel headless`

| Command | Description |
| --- | --- |
| `flywheel headless snapshot-auth --auth-profile <profile> --output <absolute-path>` | Export one auth profile as a one-use snapshot that a trusted headless run reads through --auth-snapshot. |

### `flywheel cloud-agents`

| Command | Description |
| --- | --- |
| `flywheel cloud-agents status [--check-idle]` | Show where agents run, the machine image, and the running machines. |
| `flywheel cloud-agents setup [--account <number>] [--ensure-image]` | Show what a setup makes in your AWS account, or set it up. |
| `flywheel cloud-agents build [--account <number>]` | Show what goes to AWS, or build the machine image. |
| `flywheel cloud-agents log` | Show the end of the log of the last failed build. |
| `flywheel cloud-agents remove [--account <number>]` | Remove Cloud agents resources only. Remote machines and their disks stay. |

### `flywheel skills`

| Command | Description |
| --- | --- |
| `flywheel skills list` | List installed skills with load counts from durable facts. |
| `flywheel skills why <name>` | Trace a skill's loads and writes to sessions and requests. |
| `flywheel skills restore <name>` | Restore an archived learned skill. |
| `flywheel skills prune [--dry-run]` | Archive learned skills with no activity in the window. |
| `flywheel skills cleanup --force` | Run forced learned-skill corpus cleanup. |
| `flywheel skills maintain` | Survey or apply learned-skill maintenance. |
| `flywheel skills doctor` | Inspect learned skills and repair moved paths. |

### `flywheel memory`

| Command | Description |
| --- | --- |
| `flywheel memory show` | Print both memory stores with usage against their limits. |
| `flywheel memory history [--store project\|global] [--json]` | List this project's memory writes and curation proposals, newest first. |
| `flywheel memory maintain` | Propose a memory curation and print it without changing memory. |

### `flywheel mcp`

| Command | Description |
| --- | --- |
| `flywheel mcp add <name> [--local] ...` | Add an MCP server: --url `<url>` for remote servers, or -- `<executable>` [args...] for local stdio servers. |
| `flywheel mcp login <name> [--local]` | Authenticate a global or project-effective remote MCP server via OAuth. |
| `flywheel mcp status [--local]` | Show global or project-effective MCP servers and their state. |
| `flywheel mcp list [--local]` | List global or project-effective MCP servers. |
| `flywheel mcp remove <name> [--local]` | Confirm scoped removal and keep saved credentials. |
| `flywheel mcp enable <name> [--local]` | Turn on an MCP server in all projects, or with --local in this project. |
| `flywheel mcp disable <name> [--local]` | Turn off an MCP server in all projects, or with --local in this project. |
| `flywheel mcp client <name> claude\|flywheel [--local]` | Set the MCP client of an HTTP server. |
| `flywheel mcp describe <name> <text> [--local]` | Describe an MCP server in one line that agents read when they choose tools. |
| `flywheel mcp import <path> [--local]` | Import servers into global or private project configuration. |

### `flywheel remote`

| Command | Description |
| --- | --- |
| `flywheel remote pair [--relay <url>]` | Show a code that pairs a phone or a browser with this machine. |
| `flywheel remote devices [revoke <id>]` | List paired devices, or revoke one. |
| `flywheel remote projects [forget <root>]` | List projects a paired device can open, or forget one. |
| `flywheel remote status` | Show relay, paired device, and process initiation status. |
| `flywheel remote machines [add <link>\|forget <machine>]` | List, pair with, or forget the machines this terminal opens projects on. |
| `flywheel remote machines setup [options] [ssh <ssh arguments>]` | Set up another machine over SSH or --aws --region `<region>`: clone your local environment (--clone `<project>`) or start fresh (--fresh, --repository `<repo>`). --copy-env sends private files, --profile `<profile>` sends a profile, and --no-open leaves the project closed. |
| `flywheel remote machines status\|start\|stop\|remove --aws --region <region>` | Manage the AWS machine. Removal keeps the disk unless you specify --delete-disk. |
| `flywheel remote profile send <profile> [--to <machine>] [--project <n\|name>]` | Send an auth profile to a paired machine and make it the default profile there. |

### `flywheel workflow`

| Command | Description |
| --- | --- |
| `flywheel workflow reducers` | List the registered reducers a map join can name. |
| `flywheel workflow verify <file>` | Verify a workflow file compiles and is sound. With --workflow `<id>`, replay a workflow read-only. |
