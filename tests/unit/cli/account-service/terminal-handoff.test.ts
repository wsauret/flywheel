import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createTerminalHandoff, LAUNCH_STATE_ENV, type TerminalHandoffOptions } from "../../../../src/cli/account-service/terminal-handoff.js"
import { REMOTE_HANDOFF_ENV } from "../../../../src/orchestration/module-contract/terminal-remote.js"
import type { ServingBuild } from "../../../../src/cli/account-service/serving-build.js"
import { takeLaunchState, type LaunchState } from "../../../../src/infra/update/distribution/launch-state.js"
import { accountServeDir } from "../../../../src/infra/platform/files/paths.js"
import { HANDOFF_SCREEN_ENV } from "../../../../src/tui/terminal/handoff-screen.js"
import type { LeftTerminal } from "../../../../src/tui/terminal/exit.js"

const roots: string[] = []
let stderr: string[] = []
beforeEach(() => {
  stderr = []
  spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})
afterEach(() => {
  mock.restore()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const target: ServingBuild = { version: "2.0.0", command: ["/versions/2.0.0/b/flywheel-bin"], env: { FLYWHEEL_NATIVE_DIR: "/versions/2.0.0/b/native/darwin-arm64" } }

function place(projectRoot: string, foreground: string): LaunchState {
  return { version: 3, projectRoot, foreground, tabs: [foreground], scroll: {}, disclosure: {}, drafts: {}, questionDrafts: {}, modal: { kind: "none" } }
}

function options(overrides: Partial<TerminalHandoffOptions> = {}): TerminalHandoffOptions {
  const userDataRoot = mkdtempSync(join(tmpdir(), "flywheel-handoff-"))
  roots.push(userDataRoot)
  mkdirSync(accountServeDir(userDataRoot, "installed"), { recursive: true })
  return { lane: "installed", userDataRoot, projectRoot: "/work/project", allowPersistentProcesses: true, printLogs: false, incoming: undefined, ...overrides }
}

class Replaced extends Error {}

/** A terminal left before any shell mounted, so it holds no place. */
function untouched(): LeftTerminal {
  return { state: undefined, resume: async () => {}, destroy: async () => {}, cede: () => () => {} }
}

/** Replacement and exit never return; a test ends the follow by throwing. */
const exited = (code: number): never => { throw new Replaced(`exit ${code}`) }

describe("the terminal handoff", () => {
  test("forwards the requested chat while the mounted terminal still awaits its catalog", async () => {
    const given = options({ sessionId: "abc123def456" })
    const commands: (readonly string[])[] = []
    const handoff = createTerminalHandoff(given, {
      leaveTerminal: async () => ({ ...untouched(), state: { ...place(given.projectRoot, "unused"), tabs: [], foreground: null } }),
      replace: (command) => { commands.push(command); return exited(0) },
      exit: exited,
    })
    await expect(handoff.follow(target)).rejects.toBeInstanceOf(Replaced)
    expect(commands).toEqual([[...target.command, "--project-root", given.projectRoot, "--session", "abc123def456", "--allow-persistent-processes"]])
  })

  test("releases what this image owns, then cedes the terminal and replaces the image at once with the serving build carrying the captured place", async () => {
    const given = options({ sessionId: "abc123def456" })
    const events: string[] = []
    const replaced: { command: readonly string[]; env: { readonly [name: string]: string | undefined }; handed: unknown }[] = []
    const handoff = createTerminalHandoff(given, {
      env: { PATH: "/bin" },
      leaveTerminal: async ({ blank }) => {
        events.push(blank ? "leave blank" : "leave")
        return {
          state: place(given.projectRoot, "session-now"),
          resume: async () => { events.push("resume") },
          destroy: async () => { events.push("destroy") },
          cede: () => {
            events.push("cede")
            // Anything that runs between the cede and the replacement, such
            // as the renderer's close settling the TUI, lands before it.
            queueMicrotask(() => { events.push("a turn passed") })
            return () => { events.push("normal screen") }
          },
        }
      },
      replace: (command, env) => {
        events.push("replace")
        replaced.push({ command, env, handed: takeLaunchState(env[LAUNCH_STATE_ENV] ?? "", given.projectRoot) })
        return exited(0)
      },
      runSuccessor: async () => { throw new Error("no successor child when the image is replaced") },
      exit: exited,
    })
    handoff.requestedSession?.opened()
    handoff.release(() => { events.push("withdraw live build") })
    handoff.release(async () => { events.push("dispose launcher") })

    await expect(handoff.follow(target)).rejects.toBeInstanceOf(Replaced)

    expect(events.slice(0, 5)).toEqual(["leave blank", "withdraw live build", "dispose launcher", "cede", "replace"])
    const [first] = replaced
    if (first === undefined) throw new Error("the terminal was not replaced")
    const { command, env, handed } = first
    // Arguments every build parses; the place rides the environment, which a
    // build that predates it ignores and starts plain.
    expect(command).toEqual(["/versions/2.0.0/b/flywheel-bin", "--project-root", "/work/project", "--allow-persistent-processes"])
    expect(env).toEqual({ PATH: "/bin", FLYWHEEL_NATIVE_DIR: "/versions/2.0.0/b/native/darwin-arm64", [LAUNCH_STATE_ENV]: expect.stringContaining(accountServeDir(given.userDataRoot, "installed")), [HANDOFF_SCREEN_ENV]: expect.any(String) })
    expect(handed).toEqual({ kind: "restore", state: place(given.projectRoot, "session-now") })
  })

  test("a replacement that fails after the terminal was ceded gives the normal screen back, names the failure, and ends the process without the renderer", async () => {
    const given = options()
    const events: string[] = []
    let statePath = ""
    const handoff = createTerminalHandoff(given, {
      env: {},
      leaveTerminal: async () => ({
        state: place(given.projectRoot, "session-now"),
        resume: async () => { events.push("resume") },
        destroy: async () => { events.push("destroy") },
        cede: () => {
          events.push("cede")
          return () => { events.push("normal screen") }
        },
      }),
      replace: (_command, env) => {
        statePath = env[LAUNCH_STATE_ENV] ?? ""
        events.push("replace")
        throw new Error("execve failed: ENOENT")
      },
      exit: (code) => {
        events.push(`exit ${code}`)
        return exited(code)
      },
    })

    await expect(handoff.follow(target)).rejects.toBeInstanceOf(Replaced)

    expect(events).toEqual(["cede", "replace", "normal screen", "exit 1"])
    expect(stderr.join("")).toContain("execve failed: ENOENT")
    expect(existsSync(statePath)).toBe(false)
  })

  test("a terminal attached to a remote machine hands its successor the project there, never a local project root", async () => {
    const given = options({ remote: "machine.project" })
    const replaced: { command: readonly string[]; env: { readonly [name: string]: string | undefined } }[] = []
    const handoff = createTerminalHandoff(given, {
      env: { [REMOTE_HANDOFF_ENV]: "stale.project" },
      leaveTerminal: async () => untouched(),
      replace: (command, env) => {
        replaced.push({ command, env })
        return exited(0)
      },
      exit: exited,
    })
    await expect(handoff.follow(target)).rejects.toBeInstanceOf(Replaced)
    expect(replaced).toEqual([{ command: ["/versions/2.0.0/b/flywheel-bin", "--remote", "--allow-persistent-processes"], env: { FLYWHEEL_NATIVE_DIR: "/versions/2.0.0/b/native/darwin-arm64", [HANDOFF_SCREEN_ENV]: expect.any(String), [REMOTE_HANDOFF_ENV]: "machine.project" } }])
  })

  test("closes the suspended renderer after its Windows successor ends, then exits with its status", async () => {
    const given = options({ incoming: undefined })
    const events: string[] = []
    let ran: { readonly [name: string]: string | undefined } = {}
    const handoff = createTerminalHandoff(given, {
      env: {},
      leaveTerminal: async ({ blank }) => ({
        state: place(given.projectRoot, blank ? "blank" : "session-now"),
        resume: async () => { events.push("resume") },
        destroy: async () => {
          events.push("destroy")
          await Promise.resolve()
          events.push("closed")
        },
        cede: () => { throw new Error("a successor child leaves the screen to the child") },
      }),
      platform: "win32",
      runSuccessor: async (_command, env) => {
        events.push("successor ran")
        ran = env
        return 3
      },
      exit: (code) => {
        events.push(`exit ${code}`)
        throw new Replaced()
      },
    })
    handoff.release(() => { events.push("release") })

    await expect(handoff.follow(target)).rejects.toBeInstanceOf(Replaced)

    expect(events).toEqual(["successor ran", "release", "destroy", "closed", "exit 3"])
    expect(ran[LAUNCH_STATE_ENV]).toBeDefined()
    expect(ran[HANDOFF_SCREEN_ENV]).toBeUndefined()
    expect(takeLaunchState(ran[LAUNCH_STATE_ENV] ?? "", given.projectRoot)).toEqual({ kind: "restore", state: place(given.projectRoot, "session-now") })
  })

  test("passes on the place it was handed when no shell has mounted yet, and nothing when it holds none", async () => {
    const given = options({ incoming: place("/work/project", "session-handed") })
    const envs: { readonly [name: string]: string | undefined }[] = []
    const replace = (_command: readonly string[], env: { readonly [name: string]: string | undefined }): never => {
      envs.push(env)
      return exited(0)
    }
    const handed: unknown[] = []
    const keep = (command: readonly string[], env: { readonly [name: string]: string | undefined }): never => {
      handed.push(takeLaunchState(env[LAUNCH_STATE_ENV] ?? "", "/work/project"))
      return replace(command, env)
    }
    await expect(createTerminalHandoff(given, { env: {}, leaveTerminal: async () => untouched(), replace: keep, exit: exited }).follow(target)).rejects.toBeInstanceOf(Replaced)
    expect(handed).toEqual([expect.objectContaining({ kind: "restore", state: expect.objectContaining({ foreground: "session-handed" }) })])

    // A place this process was itself handed and inherited never reaches a successor that gets none.
    await expect(createTerminalHandoff(options(), { env: { [LAUNCH_STATE_ENV]: "/stale.json" }, leaveTerminal: async () => untouched(), replace, exit: exited }).follow(target)).rejects.toBeInstanceOf(Replaced)
    expect(envs[1] !== undefined && LAUNCH_STATE_ENV in envs[1]).toBe(false)
  })

  test("resumes the terminal, removes the state file, and reports the same failure after a successor that cannot start", async () => {
    const given = options()
    const events: string[] = []
    let followed = 0
    const handoff = createTerminalHandoff(given, {
      env: {},
      leaveTerminal: async () => ({ state: place(given.projectRoot, "session-now"), resume: async () => { events.push("resume") }, destroy: async () => { throw new Error("failed handoff keeps the renderer resumable") }, cede: () => { throw new Error("a successor child leaves the screen to the child") } }),
      replace: undefined,
      runSuccessor: async (_command, env) => {
        followed += 1
        const path = env[LAUNCH_STATE_ENV] ?? ""
        expect(existsSync(path)).toBe(true)
        events.push(path)
        throw new Error("Executable not found")
      },
      exit: () => { throw new Error("must not exit") },
    })

    await expect(handoff.follow(target)).rejects.toThrow("Executable not found")
    expect(events[1]).toBe("resume")
    expect(existsSync(events[0] ?? "")).toBe(false)
    // A handoff that failed once is a fault, not a loop of suspend and resume.
    await expect(handoff.follow(target)).rejects.toThrow("Executable not found")
    expect(followed).toBe(1)
  })
})
