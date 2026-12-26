# Flywheel

Run a team of coding agents on your subscriptions.

[Flywheel](https://flywl.sh/) is an open-source coding agent. Give it a goal and a few constraints. Planning stays brief: its agents run small experiments on your code in parallel, check each other's findings, and use the results to decide what to build.

In our [October 2026 comparison](bench/findings/workflow-audit-results.md#2026-10-23-parity-run) against Claude Code with Ultracode, Flywheel had **30% lower estimated API cost** and **22 wins, 11 losses, and 11 ties** in blinded judging. Standalone subagents were off in Flywheel. While tuning Flywheel, we repeatedly saw estimated costs 20 to 30% below Claude Code's.

## Install

macOS and Linux:

```bash
curl -fsSL https://github.com/wsauret/flywheel/releases/latest/download/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://github.com/wsauret/flywheel/releases/latest/download/install.ps1 | iex
```

Run `flywheel` in your project and sign in if prompted. The release includes the Claude engine and needs no separate Bun, Node, or Claude installation. On Alpine Linux, run `apk add libstdc++ curl` before you install.

## Why Flywheel

- [Test several ideas in parallel before you build](#parallel-experiments)
- [Continue on another account when one reaches its limit](#subscriptions-and-quota)
- [Close the terminal while the work continues](#unattended-work-and-recovery)
- [Ask about decisions from earlier chats](#search-earlier-chats)
- [Choose a model for each role](#models-by-role)
- [Use the same chat on every device](#browser-phone-and-vs-code)

## Parallel experiments

Agents try different approaches on your code at the same time, and the results decide what gets built. For example, two agents can each write a query for a CSV export and run it on the same orders. If one query returns an order that the user cannot access, the team builds on the other.

Open the workflow card to see what each agent tried and how it verified the result.

<p align="center"><img src="website/public/media/hero.png" alt="A chat in Flywheel's terminal with five reviewers working in parallel" width="92%"></p>

Set **Workflows** to **On**, **Off**, or **Ask**, which lets you approve each team before it starts. You can interrupt or resume individual agents in the terminal. Limits on time, attempts, or reported tokens stop new attempts from starting.

**Persistent mode** defaults to **Auto**. Use `/persistent on` to ask for deeper verification. It does not change your model, effort, or approvals.

## Subscriptions and quota

Connect paid accounts for **Claude, ChatGPT, GitHub Copilot, SuperGrok, OpenCode Go, or OMP Pass**. When one account reaches its limit, Flywheel continues the same turn on your next eligible account for the same model. It tries these accounts before it spends money on extra usage. When providers report reset times, it prefers the account whose included quota expires soonest.

- **Paid usage:** Subscription overage starts off. Approve prepaid or automatic billing per account and mode in Provider Settings. Authorized paid routes and configured API keys can serve when included quota cannot. On OpenRouter and OpenCode Go, you can also prefer eligible free routes where available.
- **Usage and alerts:** `/usage` shows reported allowances, reset times, and usage history. It separates estimated spend from included subscription value. Set alerts per profile. The Copilot monthly cap checks provider-reported pooled included credits, not Flywheel-only consumption or paid usage.
- **Claude sign-in:** For interactive sign-in, Anthropic's Claude engine handles the login and keeps the token.
- **Google Antigravity:** To use Antigravity for Gemini, enable the separate route in Settings and confirm the warning. It uses Google's own sign-in and does not rotate between Antigravity accounts.

## Unattended work and recovery

Work continues on your machine or server after you close the terminal. Choose **Interrupt** to pause a turn or **Close chat** to close the chat. If Flywheel crashes or restarts, running work resumes on its own. During a planned update, Flywheel hands running commands and turns to the new release.

If every eligible account runs out of quota, the chat can wait for the reset and continue on its own.

## Search earlier chats

Ask the main chat, “What was the exact error we hit last month, and why did we change the plan?” It can search the original messages and tool results of every chat in the project.

Before planned compaction, the agent saves the goal, decisions, and next steps in a checkpoint, and it searches the original transcript for details. The paper [You Don't Need Long Context, You Need the Record](https://arxiv.org/abs/2611.39334) studies this approach.

- **Search:** In the terminal, `/find` searches the open transcript and `Ctrl+S` finds earlier chats by content. In the web client, use Find > **All chats**.
- **Side questions and branches:** `/btw` asks a side question without interrupting the job. `/fork` branches the conversation. `/compact` makes room in the context now.
- **Messages between chats:** One chat can ask another about its work or send instructions to a running workflow. You can see the messages in both transcripts.

## Models by role

Use `/model` to see eligible providers, known prices, and supported effort. Set a model and effort for each role, such as a fast model to explore and a stronger one to review. You can override them for a workflow or an individual agent, and switch a chat's model without starting the conversation again.

## Browser, phone, and VS Code

<p align="center">
  <img src="website/public/media/web.webp" alt="A chat in the Flywheel browser client showing a branch review with agents at work" width="71%">
  <img src="website/public/media/phone.webp" alt="The Flywheel phone client showing the same chat at the same moment" width="20.4%">
</p>

- **Local browser:** Run `flywheel web` in your project. In the browser that it opened, [remote.flywl.sh/local](https://remote.flywl.sh/local) opens the known projects on that machine again while the service runs.
- **Phone or another browser:** In Flywheel, run `/remote` and scan the QR code or open the pairing link. The phone can wake a known project or clone a repository using the machine's Git access. Add the app to your Home Screen to retain pairing. Use `flywheel remote devices` to list or revoke paired devices.
- **Relay:** The hosted relay carries end-to-end encrypted chats, sees routing data, and delivers the phone's client files. Read the [relay privacy details](docs/privacy.md#remote-access) or [run your own relay](relay/README.md#self-hosting-the-relay).
- **VS Code:** Install the [Flywheel extension](https://marketplace.visualstudio.com/items?itemName=flywheel-core-team.flywheel) to use the same workspace chats and send an error from the lightbulb menu. Opt in to installation on SSH hosts through Microsoft Remote - SSH.

**Needs you** lists the chats with an open question and the chats that finished or failed since you last looked. Phone push is optional and needs permission. On iOS, add the app to the Home Screen first. The separate project **Notifications** list keeps notices for 48 hours.

## Memory and skills

Tell Flywheel which checks your project needs before a release. It can remember them across chats and save a repeatable procedure as a skill you can read and edit.

- `/learn` reviews a chat for lessons.
- `/memory history` shows saved changes.
- `flywheel skills why <name>` traces a skill's use.

You can turn Learning off and still search earlier chats with Recall.

## Run Flywheel on another machine

Use a cloud server or a desktop at home, and open its projects from your computer.

1. Run `flywheel remote machines setup` on your computer.
2. Paste the SSH command you use to connect, such as `ssh ubuntu@203.0.113.7`.
3. Press Enter to clone your local environment, or type `f` to start fresh.

**Clone** asks you to choose a project and shows what setup sends. Press Enter to start, then approve the sign-ins in your browser. The rest needs no input. The machine gets:

- the project with its uncommitted files, branches, and stashes
- all of the project's chats and the auth profiles they use
- your settings, skills, and memory
- the project's private files, each shown by path first

Sign-in tokens never leave your computer. Chats that were working wait on the machine until you resume them. If the upload stops, run setup again to continue it.

**Start fresh** sends nothing from your computer. Setup signs the machine in to GitHub, clones the repository you name, and installs its tools.

Setup installs the release you are running if needed. If you run a source or local build, Flywheel must already be installed on the other machine. Existing files on the machine stay as they are. Without SSH, use the link from `flywheel remote pair` on the other machine and start fresh.

For scripts, supply SSH access that does not prompt. `--clone` names the project, and `--copy-env` allows the private files. For a fresh start, use `--repository`. `flywheel remote machines setup --help` lists all options.

```bash
flywheel remote machines setup --clone my-app --copy-env --no-open ssh -i ~/keys/new.pem ubuntu@203.0.113.7
```

Run `flywheel --remote` to open a project from a paired terminal.

## CI and headless

Run one task in your project without opening the terminal interface. Add `--jsonl` for versioned progress and result records on standard output.

```bash
flywheel --headless --task 'Summarize the changes in this branch' --jsonl
```

For an editor or automation client that speaks Agent Client Protocol, run `flywheel --headless` without `--task`. Add `--unattended` for one ACP prompt without interactive questions or waits for spent quota. `flywheel --help` lists the model, profile, deadline, and tool options.

## Profiles, tools, and themes

- **Profiles:** Give Work and Personal profiles their own accounts, model choices, and spend permissions. Bind each project to a private default. Use `/profile` to switch a chat or change the default for new chats.
- **MCP servers and connectors:** Import your MCP servers with `flywheel mcp import .mcp.json`, and sign in to servers that require OAuth. Optional claude.ai connectors can serve models from other providers.
- **Optional capabilities:** Disable them in Settings without losing their history.
- **Claude Code package:** The [latest release](https://github.com/wsauret/flywheel/releases/latest) includes a separate package for Claude Code with the chat agent, specialist agents, and skills, not the full Flywheel runtime.
- **Themes and font:** Switch among about 40 bundled themes without a restart. Run `flywheel font install` for Monaspace Argon, then select it in your terminal settings.
- **Tabs and speed:** `Ctrl+N` opens another chat tab. `/stats` compares measured streaming speed by model and effort for the current chat and its agents.

## Status and requirements

Flywheel is early software (0.x). Interfaces, commands, and settings can still change between releases.

Flywheel has no model service of its own. Use one of these:

- a supported subscription
- an API key for Anthropic, OpenAI, Google, Vertex AI express, DeepSeek, OpenRouter, or a compatible endpoint
- a local OpenAI-compatible server that does not require a key

## Platforms

Flywheel ships for macOS (Apple silicon and Intel), Linux (x64 and ARM64, glibc and musl), and Windows (x64 and ARM64). The installer verifies the selected release archive against the published SHA-256 checksum. Automatic installation of updates is on by default. Change it in Settings.

## Safety

Flywheel agents run commands and edit files with your user account's permissions, without asking before each step. Shell guards are not a sandbox. For untrusted work, use an isolation boundary such as a container or virtual machine. A disposable checkout alone does not confine what commands can touch.

**Computer use** is on by default. It can control open apps across projects and send app content and unmasked window screenshots to model providers. Chat history can retain this content. Turn off **Computer use** in Settings to prevent new actions.

## Privacy

Flywheel requires no Flywheel account and has no product analytics. Usage records stay on your machine and appear in your own clients. Inference sends prompts and files to the providers you configure. Tools can send content to services you use, such as web search and MCP servers. Automatic crash reports are opt-in; `/report` sends a report when you ask. [What Flywheel sends over the network](docs/privacy.md) lists the traffic and its controls, including remote access and bug reporting.

## Getting help

Ask questions in the [Q&A discussions](https://github.com/wsauret/flywheel/discussions/categories/q-a). [SUPPORT.md](SUPPORT.md) says where bugs, feature requests, and security reports go.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). The design lives in [architecture intent](docs/architecture-intent/) and [product intent](docs/product-intent/). Start with [agency](docs/architecture-intent/agency.md) to see why the system looks the way it does.

Flywheel is licensed under [Apache 2.0](LICENSE). Credits are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
