# Flywheel for VS Code

**Run a team of coding agents on your subscriptions, without leaving the editor**

![Flywheel in VS Code: a source file open in the editor, and a Flywheel session beside it that changed the file, shows the edit as a diff, and reports the result](https://flywl.sh/media/vscode.webp)

Flywheel is an open-source coding agent. Ask for a change and it edits the files, runs the commands, and checks the result. For a bigger job, it can put a team of agents on it: they try ideas on your code at the same time, check each other's work, and build on what held up. It runs on the Claude, ChatGPT, Copilot, and other subscriptions you already pay for.

## Get started

1. Install the extension and open a folder.
2. Open the Flywheel panel and choose a provider.
3. Ask for a change.

You don't need to install anything else. If Flywheel isn't on your machine yet, the extension installs the current release the first time it starts, and Flywheel keeps itself up to date from then on.

## What you can do with it

### Point at code instead of describing it

Select code and add it to your message, or attach files, symbols, and problems with VS Code's own pickers. The lightbulb on an error or a warning offers **Fix**, and on a selection it offers **Explain**. Flywheel shows each file edit as a diff.

| Do this | macOS | Windows and Linux |
| --- | --- | --- |
| Add the selected code | `Cmd+Shift+L` | `Ctrl+Shift+L` |
| Open actions, skills, and settings | Type `/` | Type `/` |

Every action is also in the command palette under **Flywheel:**, such as **Flywheel: Open panel** and **Flywheel: Mention a project file**. To give one a key of your own, use VS Code's Keyboard Shortcuts.

### Review the changes in a session

Open **Review** to read the session's Git changes. Select a line or range on either side of a diff and save a draft. Send all drafts together to the agent. **Finish review** marks every change as reviewed across clients, so you can return to just the new changes.

### Close the window while the work continues

Agents work in a background service, so you can reload or close VS Code in the middle of a job. The panel shows the same session when you come back. If Flywheel crashes or updates, running work picks up again by itself.

### Keep going when an account hits its limit

Connect Claude, ChatGPT, GitHub Copilot, SuperGrok, OpenCode Go, OMP Pass, or Fireworks Nexus, with several accounts if you have them. When one runs out in the middle of a turn, Flywheel continues that turn on the next account that has the same model. It never touches paid overage until you allow it. If every account is spent, your session can wait for the reset and carry on.

You can also add API keys for Anthropic, OpenAI, Google, DeepSeek, OpenRouter, or any OpenAI-compatible endpoint. An API key serves only when no subscription can.

For Claude, Anthropic's own engine handles the sign-in and keeps the token. The one exception is a token from `claude setup-token`, which you can paste on a machine that has no browser. Your Claude Code login and settings stay as they are.

### See what every agent is doing

A team of agents shows as a card in the session. Open the card to see each agent, its model, and what it found. You can interrupt the team, and a message to an interrupted team starts it again. To approve each team before it starts, set Workflows to **Ask**.

### Take the session with you

The same live session opens in your terminal, your browser, and on your phone. Run `flywheel` in a terminal, `flywheel web` for the browser, or `/remote` to pair your phone with a QR code. There is no account to create. Sessions are end-to-end encrypted on their way to your phone. The relay in between can't read them, but it does see [connection and routing data](https://github.com/wsauret/flywheel/blob/main/docs/privacy.md#remote-access).

The [user guide](https://github.com/wsauret/flywheel/blob/main/docs/guide.md) covers models for each role, profiles, memory and skills, MCP servers, and CI.

## Safety

Agents run commands and edit files with your user account's permissions, and they don't ask before each step. Flywheel's shell guards catch ordinary mistakes, but they are not a sandbox, and a command can change files that no diff shows. For code you don't trust, use a container or a virtual machine. A dev container works well.

**Computer use** is on by default. It lets agents control open apps, in any project, and send app content and unmasked window screenshots to your model providers. Turn it off in Settings to prevent new actions.

## Requirements

- VS Code 1.96 or later and an open folder.
- macOS (Apple silicon or Intel), Linux (x64 or ARM64, glibc or musl), or Windows (x64 or ARM64). On Alpine Linux, run `apk add libstdc++` first.

In SSH, WSL, and dev container windows, Flywheel runs on the remote side, next to your project, and installs itself there if needed. With Microsoft's Remote - SSH extension, Flywheel offers to add itself to new SSH hosts. To change that later, run **Flywheel: Install automatically on SSH hosts** or **Flywheel: Stop installing automatically on SSH hosts**.

Two settings cover unusual setups: `flywheel.executablePath` selects another Flywheel executable, and `flywheel.projectRoot` selects another project folder.

## Privacy

There is no Flywheel account and no product analytics. Your prompts and code go to the model providers you configure. Agent tools can also send content elsewhere, such as to an MCP server, a web search service, or a host that a shell command reaches. Credentials go only to their own provider.

Sessions and settings stay on the machine where Flywheel runs. Your settings are in `~/.flywheel/`, and the sessions of a project are in its folder in `~/.flywheel/projects/` or in the `.flywheel/` folder of the project. Automatic crash reports are off unless you opt in, and they never hold conversations or file content. [What Flywheel sends over the network](https://github.com/wsauret/flywheel/blob/main/docs/privacy.md) lists the traffic and its controls.

## Help

Report a bug from the `/` menu, or open an issue on [GitHub](https://github.com/wsauret/flywheel/issues). Remove source code, personal information, and credentials from anything you post there.

Flywheel is licensed under [Apache 2.0](https://github.com/wsauret/flywheel/blob/main/LICENSE).
