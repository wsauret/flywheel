import { expect } from "bun:test"
import { Redacted } from "effect"
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { changeProject, openProject } from "../../../../../src/infra/projects/project-records.js"
import { knownProjects } from "../../../../../src/orchestration/app-service/account/known/known-projects.js"
import type { SetupClient } from "../../../../../src/orchestration/modules/remote/cli/machine-pairing.js"
import type { MachineSetupDependencies } from "../../../../../src/orchestration/modules/remote/cli/machine-setup.js"
import type { SshCommand } from "../../../../../src/orchestration/modules/remote/terminal/ssh-run.js"
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { type fakeClient, LINK, RELEASE } from "./_machine-client.js"
import { loopbackHost, machineHome } from "./_machine-loopback.js"

/** The SSH run that pairs: the machine's pairing window shows `LINK`. */
const PAIRING = { output: [LINK], status: 0 }
const temporary = temporaryDirectories()
export const TARGET = { output: [JSON.stringify({ home: "/home/me", root: "/home/me/project", repositoryRoot: "/home/me/project", repository: "github.com/octocat/spoon-knife" })], status: 0 }
const SIGNED_IN = { output: ["flywheel-github already octocat"], status: 0 }

interface Script { readonly say?: readonly string[]; readonly questions?: readonly string[]; readonly output?: readonly string[]; readonly status: number }

/** What a command of setup is for, by text that only it holds. */
const KINDS = [["pair", "remote pair"], ["github", "gh auth"], ["github", "auth login"], ["inspect", "--inspect-project"], ["tools", "mise"], ["receive", "--receive"], ["identity", "git config"]] as const

/** The machine behind SSH, with its account home at `home`. It answers each
 *  command by what the command is for, and the real receiver takes uploads. */
export function fakeSsh(scripts: { readonly enrollmentError?: string; readonly pair?: Script; readonly github?: Script; readonly inspect?: Script | ((placement: string) => Script); readonly tools?: Script; readonly home?: string; readonly cutAfterParts?: number } = {}) {
  const home = scripts.home ?? machineHome(temporary("fw-machine-"))
  const loopback = loopbackHost(home, scripts.cutAfterParts === undefined ? {} : { cutAfterParts: scripts.cutAfterParts })
  const runs: { readonly kind: string; readonly command: readonly string[]; readonly env: SshCommand["env"]; readonly answers: string[]; ended: boolean }[] = []
  const runner: MachineSetupDependencies<SetupClient>["runSsh"] = async ({ words: command, env, stdin }, terminal) => {
    const last = command.at(-1) ?? ""
    const kind = KINDS.find(([, text]) => last.includes(text))?.[0] ?? "other"
    const answers: string[] = []
    const run = { kind, command, env, answers, ended: false }
    runs.push(run)
    const end = async () => { run.ended = true }
    if (kind === "receive") return await loopback.host.start(last, terminal, stdin)
    const inspect = scripts.inspect ?? TARGET
    const answer = new Map<string, Script>([
      ["pair", scripts.pair ?? PAIRING], ["github", scripts.github ?? SIGNED_IN], ["tools", scripts.tools ?? { status: 0 }],
      ["inspect", typeof inspect === "function" ? inspect(last) : inspect],
    ])
    const script = answer.get(kind) ?? { status: 0 }
    for (const line of script.say ?? []) terminal.say(line)
    try {
      for (const question of script.questions ?? []) run.answers.push(await terminal.ask(question, true, new AbortController().signal))
    } catch (cause) {
      // A question nobody answered ends the run, which then rejects with it.
      const exited = Promise.reject(cause)
      exited.catch(() => {})
      return { exited, end }
    }
    for (const line of script.output ?? []) terminal.output(line)
    return { exited: Promise.resolve(script.status), end }
  }
  return { runner, runs, home, enrollmentError: scripts.enrollmentError, kinds: () => runs.map(({ kind }) => kind) }
}

/** What the fake prompt answers to stand for Ctrl+C, and the rejection it makes. */
export const CTRL_C = "<ctrl-c>"
class Interrupted extends Error {}

const unused = (): never => { throw new Error("not used here") }

export function setup(client: ReturnType<typeof fakeClient>, ssh: ReturnType<typeof fakeSsh>, answers: readonly string[], mode: { readonly interactive?: boolean } = {}) {
  const printed: string[] = []
  const errors: string[] = []
  const asked: { readonly question: string; readonly secret: boolean; readonly trimmed: boolean }[] = []
  /** What reached the machine's account, and the relay, in order. */
  const sent: string[] = []
  const opened: string[] = []
  const browsed: string[] = []
  const pending = [...answers]
  const accountHome = realpathSync(temporary("fw-setup-"))
  const projectRoot = join(accountHome, "project")
  const deps: MachineSetupDependencies<typeof client> = {
    directories: { accountHome, userDataRoot: join(accountHome, ".flywheel"), ...projectFolders(projectRoot), executionCwd: projectRoot },
    machineEnrollments: [async (_host, target) => {
      if (ssh.enrollmentError) throw new Error(ssh.enrollmentError)
      sent.push(JSON.stringify(target))
    }],
    runCommand: async (command) => ({ stdout: command.at(-1) === "user.name" ? "Ann O'Hara\n" : "", stdoutBytes: new Uint8Array(), stderr: "", exitCode: 0, timedOut: false }),
    print: (line) => { printed.push(line) },
    error: (line) => { errors.push(line) },
    interactive: mode.interactive ?? true,
    prompt: async (question, options) => {
      asked.push({ question, secret: options?.secret === true && options.keyHint === false, trimmed: options?.trim !== false })
      // A wait that another source can settle, such as the GitHub sign-in's,
      // waits as a person who types nothing does, until that source settles
      // it. SSH's questions, answered as typed, take the next answer.
      const signal = options?.signal
      if (signal !== undefined && options?.trim !== false) return await new Promise<string>((_resolve, reject) => { signal.addEventListener("abort", () => { reject(new Error("settled elsewhere")) }, { once: true }) })
      const answer = pending.shift()
      if (answer === undefined) throw new Error(`no answer for: ${question}`)
      if (answer === CTRL_C) throw new Interrupted()
      return answer
    },
    cancelledPromptStatus: (cause) => cause instanceof Interrupted ? 130 : undefined,
    release: RELEASE,
    repository: "someone/flywheel",
    openClient: async () => client,
    runSsh: ssh.runner,
    profiles: () => ({ id: "work", availableProfiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }, { id: "team-2", displayName: "Team" }], retirements: {} }),
    projects: () => [],
    settings: () => Redacted.make("theme = \"dark\"\n"),
    openAccount: async () => ({
      home: ssh.home,
      // The fake `sendProfile` never calls it.
      runtime: { query: unused, dispatch: unused, subscribe: unused },
      adoptProfile: async ({ id }) => `${id}-there`,
      adoptSettings: async (_text, profile) => { sent.push(`settings ${profile?.from ?? "alone"}`); return 1 },
      exists: async (paths) => paths.map((path) => existsSync(path)),
      close: async () => {},
    }),
    sendProfile: async (_runtime, { from, to }) => { sent.push(`profile ${from} as ${to}`); return true },
    sendProfileThrough: async (sentThrough, selection, profileId) => {
      sentThrough.close()
      sent.push(`profile ${profileId} through ${selection.placementId}`)
      return 0
    },
    cleaningUp: async (_cleanUp, work) => await work(),
    open: async (handoff) => {
      opened.push(handoff)
      return 0
    },
    openUrl: async (url) => {
      browsed.push(url)
      return true
    },
  }
  return { deps, printed, errors, asked, sent, opened, browsed }
}

export function save(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

export function withClone(run: ReturnType<typeof setup>, remote = "git@github.com:Octocat/Spoon-Knife.git"): typeof run.deps {
  const { projectRoot } = run.deps.directories
  mkdirSync(join(projectRoot, ".git"), { recursive: true })
  return {
    ...run.deps,
    runCommand: async (command) => {
      if (command.includes("--error-unmatch")) return { stdout: "", stdoutBytes: new Uint8Array(), stderr: "", exitCode: command.at(-1) === join(projectRoot, "tracked") ? 0 : 1, timedOut: false }
      const stdout = command.includes("ls-files") ? ".env\0nested/.env.local\0" : `remote.origin.url ${remote}\n`
      return { stdout, stdoutBytes: Buffer.from(stdout), stderr: "", exitCode: 0, timedOut: false }
    },
  }
}

/** Two local projects, the current folder inside the second one. */
export function withProjects(run: ReturnType<typeof setup>): typeof run.deps {
  const { accountHome } = run.deps.directories
  const [first, second] = [join(accountHome, "first"), join(accountHome, "second")]
  save(join(first, "a.txt"), "first")
  save(join(second, "b.txt"), "second")
  save(join(second, ".env"), "TOKEN=fixture-value\n")
  return { ...run.deps, directories: { ...run.deps.directories, ...projectFolders(second), executionCwd: second }, projects: () => [{ root: first, label: "first" }, { root: second, label: "second" }] }
}

/** Two checkouts of the same repository, one taking the other's old path. */
export function replaceableProject(run: ReturnType<typeof setup>) {
  const deps = withProjects(run)
  const { projectRoot, userDataRoot } = deps.directories
  const register = (content: string) => {
    save(join(projectRoot, ".git/config"), '[remote "origin"]\n url = https://github.com/example/app.git\n')
    save(join(projectRoot, "b.txt"), content)
    const { id } = openProject(userDataRoot, projectRoot)
    changeProject(userDataRoot, id, project => ({ ...project, lastAttachedAt: 1 }))
    return id
  }
  const original = register("original")
  const replace = () => {
    renameSync(projectRoot, projectRoot + "-moved")
    expect(register("replacement")).not.toBe(original)
  }
  const runCommand: typeof deps.runCommand = async (command, options) => command.includes("--get-regexp")
    ? { stdout: "remote.origin.url https://github.com/example/app.git\n", stdoutBytes: new Uint8Array(), stderr: "", exitCode: 0, timedOut: false }
    : await deps.runCommand(command, options)
  return { ...deps, replace, runCommand, projects: () => knownProjects(deps.directories) }
}
