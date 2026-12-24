import { describe, expect, spyOn, test } from "bun:test"

import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import { createLoginShellPath } from "../../../../src/infra/environment/login-shell-path.js"
import type { OwnedCommandOptions } from "../../../../src/infra/owned-command.js"
import { createGitAiAttributionService, type GitAiAttributionServiceOptions } from "../../../../src/orchestration/agent-runtime/git-ai-attribution-service.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import type { DaemonizingCommandOptions } from "../../../../src/infra/supervision/persistent/daemonizing-command.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../helpers/owned-command-fake.js"

const identity = { model: "openai/gpt-5", conversationId: "conversation-1" }
const change = (path: string) => ({ path, beforeContent: "before\n", afterContent: "after\n" })

function serviceOver(answer?: Parameters<typeof fakeOwnedCommandRunner>[0], options: Partial<GitAiAttributionServiceOptions> = {}) {
  const { run, calls } = fakeOwnedCommandRunner(answer)
  return { service: createGitAiAttributionService({ runOwnedCommand: run, runDaemonizingCommand: async () => 0, resolveExecutable: () => "git-ai", ...options }), calls }
}

function payloadOf(options: OwnedCommandOptions | undefined) {
  return JSON.parse(options?.stdin ?? "null")
}

describe("GitAiAttributionService", () => {
  const directory = temporaryDirectories()

  /** A directory that Git reads as a work tree: a clone holds a `.git` directory, and a linked worktree a file. */
  function workTree(kind: "clone" | "linked" = "clone"): string {
    const root = realpathSync(directory("git-ai-work-tree-"))
    if (kind === "clone") mkdirSync(join(root, ".git"))
    else writeFileSync(join(root, ".git"), "gitdir: /scratch/clone/.git/worktrees/linked\n")
    return root
  }

  test("emits one exact human and ai_agent pair without passing secrets to either checkpoint", async () => {
    const root = workTree()
    const file = join(root, "src", "a.ts")
    const previous = process.env.FLYWHEEL_GIT_AI_TEST_SECRET
    process.env.FLYWHEEL_GIT_AI_TEST_SECRET = "must-not-cross"
    const { service, calls } = serviceOver()
    try {
      await expect(service.checkAvailability()).resolves.toEqual({ kind: "available" })
      expect(calls).toEqual([])
      service.direct({ identity, files: [change(file)] })
      await service.readyForCommit()
    } finally {
      await service.dispose()
      if (previous === undefined) delete process.env.FLYWHEEL_GIT_AI_TEST_SECRET
      else process.env.FLYWHEEL_GIT_AI_TEST_SECRET = previous
    }

    expect(calls.map(({ options }) => payloadOf(options))).toEqual([
      { type: "human", repo_working_dir: root, will_edit_filepaths: [file], dirty_files: { [file]: "before\n" } },
      {
        type: "ai_agent", repo_working_dir: root, transcript: { messages: [] }, agent_name: "opencode",
        edited_filepaths: [file], dirty_files: { [file]: "after\n" }, model: "openai/gpt-5", conversation_id: "conversation-1",
      },
    ])
    for (const { command, options } of calls) {
      expect(command).toEqual(["git-ai", "checkpoint", "agent-v1", "--hook-input", "stdin"])
      expect(options?.cwd).toBe(root)
      expect(options?.env).toBeDefined()
      expect(options?.env?.FLYWHEEL_GIT_AI_TEST_SECRET).toBeUndefined()
    }
  })

  test("finds and runs git-ai on a login shell PATH that arrives after the startup check", async () => {
    const LOGIN_PATH = "/scratch/login/bin:/usr/bin"
    const loginShellPath = createLoginShellPath({ platform: "darwin" })
    const { service, calls } = serviceOver(undefined, { loginShellPath, resolveExecutable: (path) => path === LOGIN_PATH ? "/scratch/login/bin/git-ai" : null })
    const published: unknown[] = []
    service.subscribe((status) => { published.push(status) })

    await expect(service.checkAvailability()).resolves.toEqual({ kind: "unavailable", reason: "command-not-found" })
    loginShellPath.adopt(LOGIN_PATH)
    expect(service.status()).toEqual({ kind: "available" })
    expect(published.at(-1)).toEqual({ kind: "available" })

    service.direct({ identity, files: [change(join(workTree(), "a.ts"))] })
    await service.dispose()
    expect(calls.map(({ command, options }) => [command[0], options?.env?.PATH])).toEqual([["/scratch/login/bin/git-ai", LOGIN_PATH], ["/scratch/login/bin/git-ai", LOGIN_PATH]])
  })

  // The container of an owned command ends the service that git-ai starts from it, and no report or commit is recorded
  // without that service.
  test("starts git-ai's own service with the person's whole environment before a report and a commit, and again only after the last start is old", async () => {
    const previous = process.env.SSH_AUTH_SOCK
    process.env.SSH_AUTH_SOCK = "/scratch/agent.sock"
    const events: string[] = []
    const environments: DaemonizingCommandOptions["env"][] = []
    let clock = 0
    let exitCode: number | undefined = 0
    const { service } = serviceOver(async (_command, options) => { events.push(payloadOf(options).type); return ownedCommandResult() }, {
      now: () => clock,
      runDaemonizingCommand: async (command, { env }) => { events.push(command.join(" ")); environments.push(env); return exitCode },
    })
    using warn = spyOn(Log.create({ service: "git-ai-attribution" }), "warn").mockImplementation(() => {})
    const file = join(workTree(), "a.ts")
    try {
      await service.checkAvailability()
      // Nothing was reported, as after a restart of the computer between an edit and its commit.
      await service.readyForCommit()
      service.direct({ identity, files: [change(file)] })
      await service.readyForCommit()
      expect(events.splice(0)).toEqual(["git-ai bg start", "human", "ai_agent"])

      clock += 60 * 60_000
      exitCode = 1
      service.direct({ identity, files: [change(file)] })
      await service.readyForCommit()
      // A git-ai without that service still takes the reports, and a failed start is no proof for the next one.
      expect(events.splice(0)).toEqual(["git-ai bg start", "human", "ai_agent", "git-ai bg start"])
      expect(warn.mock.calls).toEqual([["git-ai did not learn of agent work", { reason: "service-not-started", files: 1, exitCode: 1 }]])
      expect(environments.map((env) => env?.SSH_AUTH_SOCK)).toEqual(Array.from({ length: 3 }, () => "/scratch/agent.sock"))
    } finally {
      await service.dispose()
      if (previous === undefined) delete process.env.SSH_AUTH_SOCK
      else process.env.SSH_AUTH_SOCK = previous
    }
  })

  test("reports each file to the work tree that holds it, one in session scratch too, and leaves out other scratch and files of no repository", async () => {
    const clone = workTree()
    const linked = workTree("linked")
    const scratch = join(clone, ".flywheel", "sessions", "s1", "scratch")
    const inScratch = join(scratch, "clone")
    mkdirSync(join(inScratch, ".git"), { recursive: true })
    const outside = realpathSync(directory("git-ai-no-repository-"))
    const { service, calls } = serviceOver()

    service.direct({ identity, files: [
      change(join(clone, "a.ts")), change(join(outside, "b.ts")), change(join(linked, "new", "c.ts")),
      change(join(scratch, "d.ts")), change(join(clone, "gone", "e.ts")), change(join(inScratch, "f.ts")),
    ] })
    await service.dispose()

    expect(calls.map(({ options }) => { const { type, dirty_files } = payloadOf(options); return [options?.cwd, type, Object.keys(dirty_files)] })).toEqual([
      [clone, "human", [join(clone, "a.ts"), join(clone, "gone", "e.ts")]], [clone, "ai_agent", [join(clone, "a.ts"), join(clone, "gone", "e.ts")]],
      [linked, "human", [join(linked, "new", "c.ts")]], [linked, "ai_agent", [join(linked, "new", "c.ts")]],
      [inScratch, "human", [join(inScratch, "f.ts")]], [inScratch, "ai_agent", [join(inScratch, "f.ts")]],
    ])
  })

  test("sends a 600-file operation whole, in pairs of at most 256 files", async () => {
    const root = workTree()
    const paths = Array.from({ length: 600 }, (_, index) => join(root, `${index}.ts`))
    const { service, calls } = serviceOver()

    service.direct({ identity, files: paths.map(change) })
    await service.dispose()

    const sent = (type: string) => calls.map(({ options }) => payloadOf(options)).filter((payload) => payload.type === type).map((payload) => Object.keys(payload.dirty_files))
    expect(sent("human").map((files) => files.length)).toEqual([256, 256, 88])
    expect(sent("human").flat()).toEqual(paths)
    expect(sent("ai_agent")).toEqual(sent("human"))
  })

  test("records an operation dropped past 64 MiB and a failed checkpoint once each, without a path, then counts the repeats", async () => {
    using warn = spyOn(Log.create({ service: "git-ai-attribution" }), "warn").mockImplementation(() => {})
    const root = workTree()
    const released = Promise.withResolvers<void>()
    const { service, calls } = serviceOver(async () => { await released.promise; return { ...ownedCommandResult("", 3), stderr: "private output" } })
    // The text counts two bytes for each character.
    const large = { path: join(root, "large.ts"), beforeContent: "x".repeat(20 * 1_024 * 1_024), afterContent: "" }

    for (let index = 0; index < 3; index += 1) service.direct({ identity, files: [large] })
    for (let index = 0; index < 40; index += 1) service.direct({ identity, files: [change(join(root, `${index}.ts`))] })
    released.resolve()
    await service.readyForCommit()
    // A failed human checkpoint sends no AI checkpoint, which would credit the agent with the text before the change.
    expect(calls).toHaveLength(41)
    service.direct({ identity, files: [large] })
    await service.dispose()

    expect(calls).toHaveLength(42)
    expect(warn.mock.calls).toEqual([
      ["git-ai did not learn of agent work", { reason: "queue-full", files: 1 }],
      ["git-ai did not learn of agent work", { reason: "checkpoint-failed", files: 1, exitCode: 3 }],
      ["git-ai still did not learn of agent work", { reason: "queue-full", repeats: 1, windowMs: expect.any(Number), exitCodes: [] }],
      ["git-ai still did not learn of agent work", { reason: "checkpoint-failed", repeats: 41, windowMs: expect.any(Number), exitCodes: [3] }],
    ])
  })
})
