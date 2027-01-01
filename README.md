<h1 align="center">Flywheel</h1>

<p align="center"><b>Run a team of coding agents on your subscriptions</b></p>

<p align="center"><a href="https://flywl.sh/"><img src="https://flywl.sh/media/hero.gif" alt="A recorded Flywheel run in the terminal: seven agents review a branch in parallel, then one agent for each finding tries to disprove it" width="100%"></a></p>

Flywheel is an open-source coding agent for your terminal, browser, phone, and VS Code. Give it a job, and it can put a whole team of agents on it. They try ideas on your real code at the same time, check each other's work, and build on what held up. It runs on the Claude, ChatGPT, Copilot, and other subscriptions you already pay for.

The clip above is a real run, sped up. Seven agents each review one changed file, 19 more try to disprove what the first seven found, and a last one writes the report.

In our [October 2026 comparison](bench/findings/workflow-audit-results.md#2026-10-23-parity-run) with Claude Code running Ultracode, Flywheel's estimated API cost was **30% lower**, and it won 22 blinded comparisons, lost 11, and tied 11. Flywheel's standalone subagents were off for that test. While tuning Flywheel, we repeatedly saw estimated costs 20 to 30% below Claude Code's.

## Install

macOS and Linux:

```bash
curl -fsSL https://github.com/wsauret/flywheel/releases/latest/download/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://github.com/wsauret/flywheel/releases/latest/download/install.ps1 | iex
```

Then run `flywheel` in your project and sign in if it asks. You don't need Bun, Node, or Claude Code installed. On Alpine Linux, run `apk add libstdc++ curl` first.

## What you can do with it

### Try ideas on your code before you commit to one

When there is more than one way to build something, Flywheel can test them instead of writing a long plan. Say you want a CSV export of filtered orders. One agent reuses the query behind the page, another writes a new one, and both run against the same orders. If the new query returns an order that the user shouldn't see, you find out before anything is built on it.

The workflow card shows what every agent tried and how it checked the result. If you want to approve each team before it starts, set Workflows to **Ask**.

### Review a session's changes

Open **Review** or type `/review` to see the net Git changes from this chat and its agents, including unpublished edits. Review flags work it cannot separate from other sessions. Select lines on either side, save comments as drafts, then send them together. If the agent is busy, the message waits as a follow-up.

**Viewed** folds a file on this device. **Finish review** saves the file versions you reviewed across devices. Next time, you see what changed since then. Choose **All changes** for the full session. Review never blocks a push.

### Keep going when an account hits its limit

<p align="center"><img src="https://flywl.sh/media/usage.webp" alt="Flywheel's usage screen: one ChatGPT account has used all of its quota and resets in 3 hours, and a second account has used 18%" width="75%"></p>

Connect Claude, ChatGPT, GitHub Copilot, SuperGrok, OpenCode Go, OMP Pass, or Fireworks Nexus, with several accounts if you have them. When one runs out in the middle of a turn, Flywheel continues that turn on the next account that has the same model. Where providers report reset times, it uses the quota that expires soonest first. It never touches paid overage until you allow it.

If every account is spent at 2 a.m., your session can wait for the reset and carry on by itself.

### Close the terminal and come back later

Agents work in a background service, so quitting the terminal doesn't stop them. If Flywheel crashes or updates in the middle of a job, the job picks up again without you. Run it on a server, and your laptop can be off.

### Ask what happened last month

<p align="center"><img src="https://flywl.sh/media/recall.webp" alt="A Flywheel session that searched the project's earlier sessions, quotes an exact error message, and explains why the plan changed" width="75%"></p>

"What was the exact error we hit last month, and why did we change the plan?" Flywheel looks up the original messages and tool results, in this session or any earlier one in the project, and answers from those.

It works the same way inside a long session. Before the context is compacted, the agent writes a short checkpoint of the goal, the decisions, and the next steps. When it needs a detail later, it searches the transcript. The paper [You Don't Need Long Context, You Need the Record](https://arxiv.org/abs/2611.39334) studies this approach.

### Follow the same session from your phone

<p align="center">
  <img src="https://flywl.sh/media/web.webp" alt="The branch review in the Flywheel browser client, with agents at work" width="71%">
  <img src="https://flywl.sh/media/phone.webp" alt="The same session at the same moment in the Flywheel phone client" width="20.4%">
</p>

Start in the terminal, check on it in the browser, and answer an agent's question from your phone. Run `flywheel web` for the browser. For the phone, run `/remote` and scan the code. There is no account to create, and sessions are [end-to-end encrypted](docs/privacy.md#remote-access) on their way through the relay. For your editor, install the [VS Code extension](https://marketplace.visualstudio.com/items?itemName=flywheel-core-team.flywheel).

### Give each job the right model

Let a fast model explore the code and a stronger one review it. `/model` sets the model and effort for each role, and you can switch to another model in the middle of a session.

### Teach it how you work

Tell Flywheel once which checks your project needs before a release, and it can remember them in later sessions. It can also save a procedure that you repeat as a skill, which is a file you can read and edit.

## Run Flywheel on another machine

Set up a cloud server or the desktop at home, and open its projects from your computer:

1. Run `flywheel remote machines setup` on your computer.
2. Paste the SSH command you use to connect, such as `ssh ubuntu@203.0.113.7`.
3. Press Enter to clone your project with its sessions and your account settings, or type `f` to start fresh.

Setup shows what it will send before it sends anything. Your sign-in tokens never leave your computer. The project's own settings file also stays there, because it can hold keys. The [user guide](docs/guide.md#another-machine) covers what is copied, setup without SSH, and scripts.

## Safety

Agents run commands and edit files with your user account's permissions, and they don't ask before each step. Flywheel's shell guards catch ordinary mistakes, but they are not a sandbox. For code you don't trust, run Flywheel in a container or a virtual machine. A separate checkout alone doesn't limit what a command can touch.

**Computer use** is on by default. It lets agents control open apps, in any project, and send app content and unmasked window screenshots to your model providers. Session history can keep that content. Turn off **Computer use** in Settings to prevent new actions.

## Privacy

There is no Flywheel account and no product analytics. Your prompts and files go to the model providers you configure, and agent tools can send content to services you use, such as web search and MCP servers. Usage records stay on your machine. Automatic crash reports are off unless you opt in, and `/report` sends a report when you ask. [What Flywheel sends over the network](docs/privacy.md) lists the traffic and its controls.

## Requirements

You need a supported subscription, an API key, or a local model server that speaks the OpenAI API and needs no key. The [user guide](docs/guide.md#accounts-and-quota) lists the providers.

Flywheel runs on macOS (Apple silicon and Intel), Linux (x64 and ARM64, glibc and musl), and Windows (x64 and ARM64). It updates itself unless you turn that off in Settings. It is early software (0.x), so commands and settings can still change between releases.

## Documentation

- [User guide](docs/guide.md): accounts and paid usage, workflows, sessions, remote machines, and CI
- [Command line](src/workflows/docs/cli.md), [slash commands](src/workflows/docs/commands.md), and [keys](src/workflows/docs/keys.md)
- [Configuration](src/workflows/docs/configuration.md) and [custom providers](src/workflows/docs/custom-providers.md)

Ask questions in the [Q&A discussions](https://github.com/wsauret/flywheel/discussions/categories/q-a). [SUPPORT.md](SUPPORT.md) says where to send bugs, feature requests, and security reports.

## Contributing

Start with [CONTRIBUTING.md](CONTRIBUTING.md). To see why the system looks the way it does, read [agency](docs/architecture-intent/agency.md), then the rest of the [architecture intent](docs/architecture-intent/) and [product intent](docs/product-intent/).

Flywheel is licensed under [Apache 2.0](LICENSE). Credits are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
