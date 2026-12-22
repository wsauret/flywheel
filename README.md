# Flywheel

**Your subscriptions. One coding team.**

Give Flywheel a goal and a few constraints. Its team of agents keeps planning brief. Agents run small experiments in parallel on your code, then use the results to decide what to build next.

Flywheel is an open-source coding agent that puts the subscriptions you already have to work together. Follow the same session in your terminal, browser, VS Code, or on your phone.

In our [published comparison with Claude Code workflows](bench/findings/workflow-audit-results.md#2026-10-23-parity-run), Flywheel won twice as many blinded comparisons as it lost at **30% lower estimated API cost**.

[Install](#install) · [Remote setup](#run-flywheel-on-another-machine) · [CI and headless](#ci-and-headless) · [Safety](#safety) · [Privacy](#privacy) · [Website](https://flywl.sh/)

## Install

macOS and Linux:

```bash
curl -fsSL https://github.com/wsauret/flywheel/releases/latest/download/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://github.com/wsauret/flywheel/releases/latest/download/install.ps1 | iex
```

Run `flywheel` in your project and sign in if prompted. The release includes the Claude engine. You do not need a separate Bun, Node, or Claude installation. On Alpine Linux, run `apk add libstdc++ curl` before you install.

## Why Flywheel

- [Test ideas side by side](#less-planning-more-experiments). Agents compare approaches on your code before building the change.
- [Keep your model when an account hits its limit](#use-your-included-quota-first). Flywheel tries your other eligible accounts before spending extra.
- [Close the terminal without stopping the job](#unattended-work-and-recovery). If quota runs out overnight, work can resume when it resets.
- [Recall a decision weeks later](#recall-exact-details-weeks-later). Ask why you ruled out an approach, even in another chat.
- [Choose a model for each role](#model-selection-by-role). Use a fast model to explore and a stronger one to review.
- [Follow one session across devices](#one-live-session-on-every-screen). Start in the terminal and answer questions from your phone.

## Less planning. More experiments.

> Add CSV export for filtered orders. Keep the public API unchanged. Show that the export respects permissions and matches the filters on screen.

Two agents try different queries in parallel on the same set of orders. One reuses the query behind the page. The other writes a query just for the export.

Suppose the first query returns the two orders on screen. The second also returns a third order from a store the user cannot access. That experiment settles the choice before anyone builds the export. The team reuses the page's query, then checks the finished CSV against the filters and permissions you specified.

Your goals and constraints stay with the team through implementation and review. Open the workflow card to see what each agent tried and how they verified the result.

<p align="center"><img src="website/public/media/hero.png" alt="Flywheel's terminal showing five reviewers working in parallel" width="92%"></p>

- **Choose when to use a team.** Set Workflows to **On**, **Ask**, or **Off**. Interrupt or resume individual agents in the terminal. Limits on time, attempts, or reported tokens stop new attempts from starting.
- **Choose how far to check.** Persistent mode defaults to **Auto**. Use `/persistent on` to ask for deeper verification, such as comparing the exported rows with the filtered list in the browser. It does not change your model, effort, or approvals.

**How the workflows compared.** While tuning Flywheel, we repeatedly saw estimated costs 20–30% below Claude Code's. In the [October 2026 comparison](bench/findings/workflow-audit-results.md#2026-10-23-parity-run), we ran 11 tasks four times each against Claude Code 2.1.310 with Ultracode. Both used Sonnet 5.5 for the main chat and workflow agents. With standalone subagents disabled in Flywheel, estimated cost at API rates was **30% lower** and average time was **5% shorter**. In blinded judging, Flywheel won 22, lost 11, and tied 11.

## Use your included quota first

Connect paid accounts for **Claude, ChatGPT, GitHub Copilot, SuperGrok, OpenCode Go, or omp pass**. Flywheel tries your other eligible accounts before it spends money on extra usage. For example, if two Claude accounts can serve the same model, Flywheel can keep the turn going on the second when the first hits its cap. You never retry by hand.

- **Use quota before it expires.** When the provider reports reset times, Flywheel prefers the account whose included quota expires soonest.
- **Decide what to pay for.** Subscription overage starts off. Approve prepaid or automatic billing per account and mode in Provider Settings. Authorized paid routes and configured API keys can serve when included quota cannot. On OpenRouter and OpenCode Go, you can also prefer eligible free routes where available.
- **Know what is left.** `/usage` shows reported allowances, reset times, and usage history. It separates estimated spend from included subscription value. Set alerts per profile. The Copilot monthly cap checks provider-reported pooled included credits, not Flywheel-only consumption or paid usage.

For interactive Claude sign-in, Anthropic's Claude engine handles the login and keeps the token. To use Google Antigravity for Gemini, enable the separate route in Settings and confirm the warning. It uses Google's own sign-in and does not rotate between Antigravity accounts.

## Unattended work and recovery

Run the work on your machine or a server. You can close the terminal without stopping the job. Choose **Interrupt** to pause a turn or **Close chat** to close the chat. If Flywheel crashes or restarts, running work resumes on its own.

If every eligible account runs out of quota, your chat can wait for the reset and continue automatically. During a planned update, Flywheel hands running commands and turns to the new release.

## Recall exact details weeks later

Ask the main chat, “What was the exact error we hit last month, and why did we change the plan?” It can check the original messages and tool results, including those in earlier chats in the same project. You do not need to keep the entire transcript in the model's context.

Before planned compaction, the agent saves the goal, decisions, and next steps in a checkpoint. That tells it where to resume. For details, it searches the original transcript. [You Don't Need Long Context, You Need the Record](https://arxiv.org/abs/2611.39334) studies how transcript search helps coding agents recover details that summaries leave out.

- **Search yourself.** In the terminal, `/find` searches the open transcript and `Ctrl+S` finds earlier chats by content. In the web client, use Find > **All chats**.
- **Explore an alternative.** Ask a side question with `/btw` without interrupting the job, or use `/fork` to branch the conversation. Use `/compact` to make room now.
- **Coordinate chats.** One chat can ask another about its work or send instructions to a running workflow. You can see the messages in both transcripts.

## Model selection by role

Use `/model` to see eligible providers, known prices, and supported effort. Set a model and effort for each role, or override them for a workflow or an individual agent. You can also switch models mid-chat without starting the conversation again.

## One live session on every screen

<p align="center">
  <img src="website/public/media/web.png" alt="The Flywheel browser client showing the Link Fixes review" width="71%">
  <img src="website/public/media/phone.png" alt="The Flywheel phone client showing a question with answer choices" width="20.4%">
</p>

Start in the terminal, check a review in the browser, and answer a question from your phone.

- **Local browser.** Run `flywheel web` in your project. With the service running, [remote.flywl.sh/local](https://remote.flywl.sh/local) opens the known projects on that machine.
- **Phone or another browser.** In Flywheel, run `/remote` and scan the QR code or open the pairing link. No Flywheel account is needed. The phone can wake a known project or clone a repository using the machine's Git access. Add the app to your Home Screen to retain pairing. Use `flywheel remote devices` to list or revoke paired devices.
- **Relay.** The hosted relay carries end-to-end encrypted chats, sees routing data, and delivers the phone's client files. Read the [relay privacy details](docs/privacy.md#remote-access) or [run your own relay](relay/README.md#self-hosting-the-relay).
- **VS Code.** Install the [Flywheel extension](https://marketplace.visualstudio.com/items?itemName=flywheel-core-team.flywheel) to use the same workspace chats and send an error from the lightbulb menu. Opt in to installation on SSH hosts through Microsoft Remote - SSH.

Use **Needs you** to find open questions and unread stops. Phone push is optional and needs permission. On iOS, add the app to the Home Screen first. The separate project **Notifications** list keeps notices for 48 hours.

## Teach it how you work

Tell Flywheel which checks your project needs before a release. It can remember the preference across chats and save a repeatable procedure as a skill you can read and edit. Run `/learn` to review a chat for lessons, `/memory history` to inspect saved changes, or `flywheel skills why <name>` to trace a skill's use. You can turn Learning off and still search earlier chats with Recall.

## Run Flywheel on another machine

Set up a cloud server or a desktop at home, then open its projects from your computer.

1. Run `flywheel remote machines setup` on your computer.
2. Paste the SSH command you use to connect, such as `ssh ubuntu@203.0.113.7`.
3. Name a repository, or press Enter to keep an existing project or skip this step.
4. Answer the other questions. Enter means yes and `n` means no. Any other question says what Enter does.

Over SSH, setup pairs the machine and installs the release you are running if needed. If you run a source or local build, Flywheel must already be installed on the other machine. Setup reuses an existing clone when it can, offers GitHub sign-in when needed, and asks before it runs the repository's mise and direnv setup. Without SSH, use the link from `flywheel remote pair` on the other machine. Setup shows you the project command to run there.

To copy ignored `.env` and `.env.*` files, run setup from your clone of the same repository. Setup lists the files and the files they reference by absolute or home-relative path. Press Enter to copy them, or type `n` to skip the copy. Setup uses SSH for private copies and adjusts paths for the remote machine.

With a project, setup can send a profile. Over SSH it can also copy your MCP settings, skills, and memory without replacing existing files. Provider logins may need a new sign-in.

For scripts, supply SSH access that does not prompt. Use `--copy-env` to opt in to sending private files and `--profile` to send the profile, MCP settings, skills, and memory. Run `flywheel --remote` to open a project from a paired terminal. Run `flywheel remote machines setup --help` for all options.

```bash
flywheel remote machines setup --repository owner/repo --profile Work --no-open ssh -i ~/keys/new.pem ubuntu@203.0.113.7
```

## CI and headless

Run a direct task in your project without opening the terminal UI. Add `--jsonl` for versioned progress and result records on standard output.

```bash
flywheel --headless --task 'Summarize the changes in this branch' --jsonl
```

For an editor or automation client that speaks Agent Client Protocol, run `flywheel --headless` without `--task`. Add `--unattended` for one ACP prompt without interactive questions or waits for spent quota. `flywheel --help` lists the model, profile, deadline, and tool options.

## Make it your own

- **Separate work from personal projects.** Use separate accounts, model choices, and spend permissions in Work and Personal profiles. Bind each project to a private default. Use `/profile` to switch a chat or change the default for new chats.
- **Bring your tools.** Import your MCP servers with `flywheel mcp import .mcp.json`, and sign in to servers that require OAuth. Optional claude.ai connectors can serve models from other providers. Disable optional capabilities in Settings without losing their history.
- **Try the agent without switching.** The [latest release](https://github.com/wsauret/flywheel/releases/latest) includes a separate package for Claude Code with the chat agent, specialist agents, and skills, not the full Flywheel runtime.
- **Make the terminal yours.** Switch among about 40 bundled themes without a restart. Run `flywheel font install` for Monaspace Argon, then select it in your terminal settings. `Ctrl+N` opens another chat tab, and `/stats` compares measured streaming speed by model and effort for the current chat and its agents.

## Status and requirements

Flywheel is early software (0.x). Interfaces, commands, and settings can still change between releases. Flywheel has no model service of its own. Use a supported subscription, an API key for Anthropic, OpenAI, Google, Vertex AI express, DeepSeek, OpenRouter, or a compatible endpoint, or a local OpenAI-compatible server that does not require a key.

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
