---
name: agent-browser
# Flywheel modified the v0.45.0 discovery guide for its catalog, bundled CLI, and shell session lifetime.
description: Use to automate websites and Electron apps, test web pages, extract data, or take browser screenshots.
---

# agent-browser

Fast browser automation CLI for AI agents. Chrome/Chromium via CDP with accessibility-tree snapshots and compact `@eN` element refs.

Use `agent-browser` from the shell. An existing CLI takes precedence over the bundled one. Skip setup and update steps in the guides. Flywheel includes the CLI, not a browser. If Chrome or Chromium is not detected, pass `--executable-path` with its full path. On Linux ARM, use the distribution's Chromium. If no compatible browser is available, tell the person what is missing.

Choose a unique `NAME` per task, not the guide's shared worktree name. Pass `--session NAME` on every browser command. Run `agent-browser --session NAME close` when finished, including after errors.

If the Unix socket path is too long, use a short, private temporary directory. Set `AGENT_BROWSER_SOCKET_DIR` to that same directory on each command for this session, including `close`.

On Windows, the browser ends with the shell that opened it. For a fixed sequence, run everything in one foreground call. For separate calls, keep the opening shell running as managed work. Follow the shell's instructions for a server. Start a new local session with a wait for the empty browser to load before navigating. Run these lines in one call, replacing `NAME` and `URL`:

```powershell
agent-browser --session NAME wait --load load --timeout 65000
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
agent-browser --session NAME open 'URL'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Wait-Process -Id (agent-browser --session NAME session info --json | ConvertFrom-Json).data.pid
```

Check the managed command's output for a successful open before using the same session in other calls. Do not repeat an uncertain navigation without checking the page first. Close the session before waiting for the managed command to finish.

Before you compare two pages, or share one signed-in browser between agents, read `references/two-pages.md` with the skill tool's resource action. It has a ready script for a side-by-side picture, so do not write a browser driver.

## Start here

This file is a discovery stub, not the usage guide. Before running any `agent-browser` command, load the actual workflow content from the CLI:

```bash
agent-browser skills get core             # start here: the loop, waits, common tasks, troubleshooting
```

The core guide ends with a table of references to load for detailed commands and flags. Use `agent-browser skills get core --full` only when you need every reference at once; it is several times larger.

The CLI serves skill content that matches the installed version. This stub cannot change between releases, which is why it only points at `skills get core`.

## Specialized skills

Load a specialized skill when the task falls outside browser web pages:

```bash
agent-browser skills get electron          # Electron desktop apps (VS Code, Slack, Discord, Figma, ...)
agent-browser skills get slack             # Slack workspace automation
agent-browser skills get dogfood           # Exploratory testing / QA / bug hunts
agent-browser skills get derive-client     # Record a HAR, derive a standalone API client for a site
agent-browser skills get webmcp-gen        # Build and validate WebMCP tools for a page
agent-browser skills get modern-web-guidance  # Apply Modern Web Guidance, then verify the page
agent-browser skills get vercel-sandbox    # agent-browser inside Vercel Sandbox microVMs
agent-browser skills get vercel  # Protected Vercel deployments and flag overrides
agent-browser skills get agentcore         # AWS Bedrock AgentCore cloud browsers
```

Run `agent-browser skills list` to see everything available on the installed version.

## Why agent-browser

- Fast native Rust CLI, not a Node.js wrapper
- Chrome/Chromium via CDP with no Playwright or Puppeteer dependency
- Accessibility-tree snapshots with element refs for reliable interaction
- Sessions, authentication vault, state persistence, video recording
- Specialized skills for Electron apps, Slack, exploratory testing, cloud providers
