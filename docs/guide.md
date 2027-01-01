# User guide

This guide holds the details that the [README](../README.md) leaves out. For every command, key, and setting, see the reference pages in the [documentation index](README.md).

## Accounts and quota

Use `/auth` in Flywheel, or `flywheel auth login` in a shell, to connect an account. Flywheel works with:

- subscriptions: Claude, ChatGPT, GitHub Copilot, SuperGrok, OpenCode Go, OMP Pass, and Fireworks Nexus
- API keys: Anthropic, OpenAI, Google, Vertex AI express, DeepSeek, OpenRouter, or a [compatible endpoint](../src/workflows/docs/custom-providers.md)
- a local OpenAI-compatible server that does not require a key

For interactive Claude sign-in, Anthropic's Claude engine handles the login and keeps the token. The release includes that engine.

To use Google Antigravity for Gemini, enable its separate route in Settings and confirm the warning. It uses Google's own sign-in and does not rotate between Antigravity accounts.

### Order of use

Flywheel tries your eligible accounts for a model before it spends money on extra usage. When a provider reports reset times, the account whose included quota expires soonest goes first. On OpenRouter and OpenCode Go, you can also prefer eligible free routes where they are available.

### Paid usage

Subscription overage starts off. Approve prepaid or automatic billing for each account and mode in Provider Settings. Paid routes that you authorized and API keys that you configured can serve when included quota cannot.

`/usage` shows reported allowances, reset times, and usage history, and it separates estimated spend from included subscription value. You can set alerts for each profile. The Copilot monthly cap checks the pooled included credits that the provider reports, not Flywheel's own use or paid usage.

### Profiles

Work and Personal profiles can have their own accounts, model choices, and spend permissions. Use `/profile` to switch a session or to change the default for new ones. You can give each project a private default.

## Models

`/model` shows eligible providers, known prices, and supported effort. Set a model and effort for each role, or override them for a workflow or an individual agent.

`/stats` compares the measured streaming speed of each model and effort for the current session and its agents.

## Workflows

A workflow is a team of agents that Flywheel starts from your session. Set Workflows to **On**, **Ask**, or **Off**. With **Ask**, you approve each team before it starts. You can interrupt or resume individual agents in the terminal. Limits on time, attempts, or reported tokens stop new attempts from starting.

Persistent mode decides how far the agent checks its own work, and it starts on **Auto**. `/persistent on` asks for deeper verification. It does not change your model, effort, or approvals.

## Sessions

- `Ctrl+N` opens a new session in its own tab.
- `/find` searches the open transcript, and `Ctrl+S` lists the sessions of all your projects and finds earlier ones by content. In the web client, use Find > **All sessions**.
- `/btw` asks a side question without interrupting the job.
- `/fork` branches the conversation.
- `/compact` makes room in the context now.
- **Interrupt** pauses a turn. **Close session** closes the session. Closing the terminal does neither.

One session can ask another about its work, or send instructions to a running workflow. The messages show in both transcripts.

**Needs you** lists the sessions that have an open question, or that finished or failed since you last looked. The separate **Notifications** list of the project keeps notices for 48 hours.

### Add a project or bring one back

Press `Ctrl+S`, then `Ctrl+A` in the terminal. On a phone or in a browser with access to the machine, choose **Add project** at the bottom of the session list. If you chose **View all** for one project, go back to the full list first. You can also search the full list for a name and choose a match under **Not in your list**.

- **Projects** shows every project the machine has on record, most recently used first. Choose one here even if you removed it from your list.
- **Create new project** suggests nearby Git folders that Flywheel has not yet registered. For another folder, type or paste its path in the terminal, for example `~/code/data`. Press `Tab` to complete a folder name. The folder must already exist.

Choosing a folder opens or creates its project and starts a new session. Earlier sessions stay available. Every client of this copy of Flywheel now lists the project. To hide an unused project without deleting its sessions or files, choose **×** on its heading.

You can also press `Ctrl+A` in `/projects` or choose **Add project** under **New session > Start in** on the phone. To clone a repository on the phone, use **Machines**.

## Memory and skills

Flywheel can remember a preference across sessions and save a repeatable procedure as a skill.

- `/learn` reviews a session for lessons.
- `/memory history` shows saved changes.
- `flywheel skills why <name>` traces a skill's use.

You can turn Learning off and still search earlier sessions with Recall.

## Browser, phone, and VS Code

**Browser.** Run `flywheel web` in your project. In the browser that it opened, [remote.flywl.sh/local](https://remote.flywl.sh/local) opens the known projects on that machine again while the service runs.

**Phone or another browser.** Run `/remote` in Flywheel, then scan the QR code or open the pairing link. Add the app to your Home Screen to keep the pairing. The phone can wake a known project or clone a repository with the machine's Git access. Push notifications are optional and need permission. On iOS, add the app to the Home Screen first. `flywheel remote devices` lists and revokes paired devices.

**Relay.** The hosted relay carries your sessions end-to-end encrypted, sees routing data, and delivers the phone's client files. Read the [relay privacy details](privacy.md#remote-access) or [run your own relay](../relay/README.md#self-hosting-the-relay).

**VS Code.** The [extension](https://marketplace.visualstudio.com/items?itemName=flywheel-core-team.flywheel) opens the same sessions, and it can send an error from the lightbulb menu. It can install itself on SSH hosts through Microsoft Remote - SSH if you opt in.

## Another machine

`flywheel remote machines setup` prepares a cloud server or another computer over SSH and asks whether to clone or start fresh. `flywheel --remote` opens a project from a paired terminal.

### Clone

Choose a project, read the list of what setup sends, and press Enter to start. Approve the sign-ins in your browser, and the rest needs no input. The machine gets:

- the project with its uncommitted files, branches, and stashes
- all of the project's sessions and the auth profiles they use
- your account settings, skills, and memory
- the project's private files, each shown by path first

Sign-in tokens never leave your computer. The settings of a single project stay there too, because they can hold keys. Sessions that were working wait on the machine until you resume them. If the upload stops, run setup again to continue it.

### Start fresh

Starting fresh sends nothing from your computer. Setup signs the machine in to GitHub, clones the repository that you name, and installs its tools.

### Requirements

Setup installs the release that you are running if the machine needs it. If you run a source or local build, install Flywheel on the other machine first. Existing files on the machine stay as they are. Without SSH, use the link from `flywheel remote pair` on the other machine and start fresh.

### Scripts

Supply SSH access that does not prompt. `--clone` names the project, and `--copy-env` allows the private files. For a fresh start, use `--repository`. `flywheel remote machines setup --help` lists all options.

```bash
flywheel remote machines setup --clone my-app --copy-env --no-open ssh -i ~/keys/new.pem ubuntu@203.0.113.7
```

## Cloud agents

When you switch between the installed and development builds on the same computer, close the project in one before opening it in the other. Unfinished cloud agents continue with their original AWS setup. A deliberate interruption still waits for Resume. If Flywheel cannot verify the original setup, it keeps the saved work. Repair that setup before retrying. New agents use the settings of the build you opened.

Many agents at once can slow your computer. With `/cloud-agents`, subagents and workflow agents run their commands and edit their files on small machines in your own AWS account. Your session, Flywheel sign-ins, and history stay on your computer.

1. Run `/cloud-agents` and choose an AWS profile and a region. Flywheel shows the account, how many AWS resources it creates there, the price, and the files that go there before it changes anything. Press **New AWS resources** to see each one. An untracked environment file stays on your computer unless you turn it on. If the profile lacks a right, it shows the policy that an administrator can grant. Setup needs the AWS CLI.
2. Choose the projects and confirm once. **Each project you open** is selected by default. It also prepares other eligible Git projects when you open them on this computer. This lets Flywheel upload their files and history, use your model to write or repair their setup scripts, and incur AWS charges without asking again. Choose **This project** to limit setup to this project. Permission to upload untracked environment files applies only to the current project.
3. Keep working. Agents start on this computer until the image is ready. You can close the window. Unrelated projects share a prebuilt public Flywheel base image that contains no project files. Flywheel builds one private Docker image for your project in your AWS account. The build runs `.agents/setup` even if Git does not track it. Your default model checks an existing script or writes a missing one. It can correct a failed build, with four builds at most. Script edits stay uncommitted for you to review.
4. Once ready, each new eligible agent gets its own machine with the current files of its directory. When the agent finishes, its file changes arrive in that directory as uncommitted changes.

### Programs and access

Describe how to work in your project as usual. Setup uses the same project and global instructions, skills, project memory and MCP descriptions as your agents. It identifies the programs and credentials those tasks need. There is no separate list of programs to maintain. Flywheel checks for changed guidance when you open the project and every five minutes while a client stays connected. A change to an instruction or skill can start another model assessment. It does not by itself require a new image. Editing memory alone does not start an assessment.

Cloud setup includes access to the project credentials it identifies, including in each project you open. You do not need to approve individual programs or credentials. For example, if a skill uses a named AWS profile, workers can use temporary credentials for that profile without your other profiles or your browser sign-in. Flywheel also supports service variables, individual keys from project environment files, and portable files that hold one credential. Allowing an entire environment file in the image is a separate choice.

Flywheel reads current values on the project computer and sends them to a new machine after setup, outside the image. Any command on that machine can read or copy them, including commands of agents that share it. Changes to your credentials or project requirements apply to new machines. To end access on a running machine, stop it. A credential that a program already copied can remain valid until you revoke it at its source.

If a login needs a browser, or a program or network is available only on the project's computer, a cloud agent can run one command there. The command shows **Project computer**. For example, an agent can write a query in the cloud, use your signed-in Snowflake CLI to run it, then analyze the results in the cloud.

The command runs with the same permissions as other agent commands on the project's computer. It starts in a temporary folder with only the input files the agent names. Only named new output files go back, up to 50 MiB in each direction. This option does not copy your login or automatically repeat a failed command. If a server runs the project, the command uses the server's programs and logins, not those of the laptop you use to view it.

### Managing machines

`/cloud-agents` has two switches. **Run this project's new agents on AWS** covers only this project. **Set up each project you open** covers the others. When you turn it off, projects that follow it run their agents on your computer again. Their images stay, and a project that you turned off yourself stays off. When you turn a project on again, it follows the second switch if both use the same account and region.

Source edits reach each new machine at launch without a rebuild, regardless of image age, file size, or commit count. Flywheel rebuilds in the background when the project setup script, dependency files, or Flywheel build recipe changes, or if AWS loses the image. While the current image serves, a machine runs setup again only if its script or dependency files differ. You can also press **Rebuild image** in `/cloud-agents`, which first shows the files and the cost.

A machine costs about $0.13 an hour at AWS list prices, only while it runs. `/cloud-agents` shows what runs, what it costs, and which machine ran short of memory, switches the project back to your computer, and removes Cloud agents from AWS. The role `AWSServiceRoleForRolesAnywhere` stays, because AWS made it and other tools can use it. **Machine access** lists the credentials that new machines get and what is not available on them. `flywheel cloud-agents` does the same from a script.

- Commits, branches, and ignored files on a machine do not come back. Only file changes do.
- Your computer must stay on and connected while agents work. Without it, their machines pause after 5 minutes and end an hour later.
- An agent that publishes your work runs on your computer.
- The project must be a Git repository without submodules.

## CI and headless

Run one task without opening the terminal interface. `--jsonl` writes versioned progress and result records to standard output.

```bash
flywheel --headless --task 'Summarize the changes in this branch' --jsonl
```

For an editor or automation client that speaks Agent Client Protocol, run `flywheel --headless` without `--task`. Add `--unattended` for one ACP prompt without interactive questions or waits for spent quota. `flywheel --help` lists the model, profile, deadline, and tool options.

## Tools and capabilities

Import your MCP servers with `flywheel mcp import .mcp.json`, and sign in to the servers that require OAuth. Optional claude.ai connectors can serve models from other providers.

You can disable optional capabilities in Settings without losing their history.

To try Flywheel's agent inside Claude Code, get the separate package from the [latest release](https://github.com/wsauret/flywheel/releases/latest). It holds the main agent, the specialist agents, and the skills, not the full runtime.

## Appearance

Flywheel has about 40 themes, and you can switch between them without a restart. `flywheel font install` installs Monaspace Argon. Select it in your terminal's settings afterwards.

## Updates

The installer checks the release archive against its published SHA-256 checksum. Automatic updates are on by default. Change that in Settings.
