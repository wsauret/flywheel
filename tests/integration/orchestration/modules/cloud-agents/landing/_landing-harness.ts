import { afterAll, beforeAll } from "bun:test"
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createCliLauncher } from "../../../../../../src/cli/account-service/runtime-launch.js"
import { ownedCommandRunner, type OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createWorkLandings, type AgentWork, type Capture, type Landing, type WorkLandings } from "../../../../../../src/orchestration/modules/cloud-agents/landing/work-landings.js"
import { getSessionFileEdits } from "../../../../../../src/orchestration/session/metadata/catalog/session-file-edits.js"
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

/** Real landings between two directories: a project with real Git, and for each agent a separate copy that stands for
 *  its cloud machine and knows the project only through packs. */

/** Runs before each process that a landing launches, with its arguments and its text input. A throw is a failed launch. */
type BeforeLaunch = (command: readonly string[], stdin: string | undefined) => void | Promise<void>

const PERSON = { GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "person", GIT_AUTHOR_EMAIL: "person@example.com", GIT_COMMITTER_NAME: "person", GIT_COMMITTER_EMAIL: "person@example.com", LC_ALL: "C" }

function processRunner(run: OwnedCommandRunner, cwd: string, extra: NodeJS.ProcessEnv = {}) {
  return async (command: readonly string[], stdinBytes?: Uint8Array): Promise<{ readonly text: string; readonly bytes: Uint8Array }> => {
    const env = { ...process.env, ...PERSON, GIT_CONFIG_GLOBAL: join(dirname(cwd), "gitconfig"), ...extra }
    const result = await run(command, { cwd, env, maxOutputBytes: 64 * 1024 * 1024, timeoutMs: 60_000, ...(stdinBytes ? { stdinBytes } : {}) })
    if (result.exitCode !== 0) throw new Error(`${command.join(" ")} exited with ${result.exitCode}: ${result.stderr}`)
    return { text: result.stdout.trimEnd(), bytes: result.stdoutBytes }
  }
}

/** Files below one directory, by relative path. */
function files(root: string) {
  const at = (path: string): string => join(root, path)
  return {
    root, at,
    write(path: string, content: string | Uint8Array, mode?: number): void {
      mkdirSync(dirname(at(path)), { recursive: true })
      writeFileSync(at(path), content)
      if (mode !== undefined) chmodSync(at(path), mode)
    },
    link(path: string, target: string): void {
      mkdirSync(dirname(at(path)), { recursive: true })
      rmSync(at(path), { force: true })
      symlinkSync(target, at(path))
    },
    remove(path: string): void { rmSync(at(path), { recursive: true, force: true }) },
    chmod(path: string, mode: number): void { chmodSync(at(path), mode) },
    text: (path: string): string => readFileSync(at(path), "utf8"),
    target: (path: string): string => readlinkSync(at(path)),
    executable: (path: string): boolean => (lstatSync(at(path)).mode & 0o111) !== 0,
    exists: (path: string): boolean => lstatSync(at(path), { throwIfNoEntry: false }) !== undefined,
    /** Every entry outside `.git`, with its content, so that two moments can be compared. */
    snapshot(): Map<string, string> {
      const entries = new Map<string, string>()
      const walk = (directory: string): void => {
        for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
          const path = directory === "" ? entry.name : `${directory}/${entry.name}`
          if (path === ".git") continue
          if (entry.isDirectory()) walk(path)
          else entries.set(path, entry.isSymbolicLink() ? `-> ${readlinkSync(at(path))}` : `${(lstatSync(at(path)).mode & 0o777).toString(8)} ${readFileSync(at(path)).toString("base64")}`)
        }
      }
      walk("")
      return entries
    },
  }
}

/** One agent's machine. Its Git directory holds only what packs brought. */
interface Machine extends ReturnType<typeof files> {
  readonly agent: string
  base: string
  git(...args: string[]): Promise<string>
  /** Captures the machine's files against its base, as the work to land. */
  capture(): Promise<Pick<AgentWork, "base" | "work" | "pack">>
  /** The objects of `commit` that its base lacks. */
  packOf(commit: string): Promise<Uint8Array>
  /** Captures and lands, and takes the new base of a landing. */
  land(options?: Partial<AgentWork>): Promise<Landing>
  /** Merges the project's files into the machine's after a conflict, with markers, and takes them as its base. */
  merge(conflict: Extract<Landing, { kind: "conflict" }>): Promise<void>
}

/** Everything of the project's repository that a landing must not change. */
interface GitState { readonly head: string; readonly branch: string; readonly refs: string; readonly stash: string; readonly objects: readonly string[]; readonly index: string }

interface Project extends ReturnType<typeof files> {
  readonly stateRoot: string
  readonly landings: WorkLandings
  git(...args: string[]): Promise<string>
  gitState(): Promise<GitState>
  capture(...agents: string[]): Promise<Capture>
  machine(agent: string, capture?: Capture): Promise<Machine>
  /** The Git commands of the landings since the last call, without their fixed options. */
  commands(): string[][]
  /** How many processes of the landings run now. */
  running(): number
  /** Another owner on the same private Git directories, as after a restart, or on the ones that `stateRoot` holds. */
  restart(options?: { readonly maxFileBytes?: number; readonly stateRoot?: string }): WorkLandings
}

export function landingHarness() {
  const directory = temporaryDirectories()
  let launcher: Awaited<ReturnType<typeof createCliLauncher>>
  let run: OwnedCommandRunner
  beforeAll(async () => {
    launcher = await createCliLauncher()
    run = ownedCommandRunner(launcher.scope.open())
  })
  afterAll(async () => { await launcher.dispose() })

  return async function project(options: { readonly setup?: (home: ReturnType<typeof files>) => void; readonly beforeLaunch?: BeforeLaunch; readonly maxFileBytes?: number; readonly git?: readonly string[] | false } = {}): Promise<Project> {
    const top = realpathSync(directory("cloud-landing-"))
    const home = files(join(top, "project"))
    mkdirSync(home.root)
    writeFileSync(join(top, "gitconfig"), `[core]\n\texcludesFile = ${JSON.stringify(join(top, "global-ignore"))}\n`)
    const git = async (...args: string[]): Promise<string> => (await processRunner(run, home.root)(["git", ...args])).text
    home.write("lines.txt", LINES)
    options.setup?.(home)
    if (options.git !== false) {
      await git("init", "-q", "-b", "main", ...options.git ?? [])
      await git("add", "--all")
      await git("commit", "-qm", "start")
    }
    const seen: string[][] = []
    let running = 0
    const observed: OwnedCommandRunner = async (command, commandOptions) => {
      if (command[0] === "git") seen.push(command.slice(1).filter(part => !part.startsWith("--git-dir=") && !part.startsWith("--work-tree=")))
      await options.beforeLaunch?.(command, commandOptions?.stdin)
      // The project's own reads see the settings of the fixture's person, not those of the developer.
      running++
      return run(command, { ...commandOptions, env: { ...commandOptions?.env, ...(command.includes(home.root) ? { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(top, "gitconfig") } : {}) } }).finally(() => { running-- })
    }
    const stateRoot = join(top, "landings")
    const landings = createWorkLandings({ stateRoot, run: observed, ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }) })
    return {
      ...home, stateRoot, landings, git,
      gitState: async () => ({
        head: await git("rev-parse", "HEAD"), branch: await git("symbolic-ref", "HEAD"), refs: await git("for-each-ref"), stash: await git("stash", "list"),
        objects: (await git("count-objects", "-v")).split("\n"), index: readFileSync(join(home.root, ".git", "index")).toString("base64"),
      }),
      capture: (...agents) => landings.capture(home.root, agents),
      commands: () => seen.splice(0),
      running: () => running,
      restart: overrides => createWorkLandings({ stateRoot, run: observed, ...overrides }),
      async machine(agent, capture) {
        const from = capture ?? await landings.capture(home.root, [agent])
        return startMachine({ agent, from, top, run, land: work => landings.land({ directory: from.directory, ...work }), pack: (await landings.startOf(from.directory, from.commit)).pack })
      },
    }
  }
}

async function startMachine(input: { readonly agent: string; readonly from: Capture; readonly top: string; readonly run: OwnedCommandRunner; readonly pack: Uint8Array; readonly land: (work: Omit<AgentWork, "directory">) => Promise<Landing> }): Promise<Machine> {
  const tree = files(join(input.top, `machine-${input.agent}`))
  const gitDir = join(input.top, `machine-${input.agent}.git`)
  mkdirSync(tree.root)
  const command = processRunner(input.run, tree.root, { GIT_CONFIG_GLOBAL: "/dev/null" })
  const git = async (args: readonly string[], stdinBytes?: Uint8Array) => command(["git", `--git-dir=${gitDir}`, `--work-tree=${tree.root}`, ...args], stdinBytes)
  await command(["git", "init", "-q", "--bare", ...(input.from.commit.length === 64 ? ["--object-format=sha256"] : []), gitDir])
  await git(["config", "core.bare", "false"])
  await git(["config", "core.ignoreCase", "false"])
  mkdirSync(join(gitDir, "info"), { recursive: true })
  writeFileSync(join(gitDir, "info", "attributes"), "* -text -filter -ident -working-tree-encoding\n")
  writeFileSync(join(gitDir, "info", "exclude"), input.from.ignoreRules.excludes)
  const receive = async (pack: Uint8Array) => { await git(["index-pack", "--stdin", "--fix-thin"], pack) }
  await receive(input.pack)
  await git(["read-tree", "--reset", "-u", input.from.commit])
  const machine: Machine = {
    ...tree, agent: input.agent, base: input.from.commit,
    git: async (...args) => (await git(args)).text,
    async capture() {
      await git(["add", "--all", "--", ".", ...input.from.ignoreRules.pathspecs])
      const work = (await git(["commit-tree", (await git(["write-tree"])).text, "-p", machine.base, "-m", "work"])).text
      return { base: machine.base, work, pack: await machine.packOf(work) }
    },
    packOf: async commit => (await git(["pack-objects", "--revs", "--thin", "--stdout", "-q"], Buffer.from(`${commit}\n^${machine.base}\n`))).bytes,
    async land(options = {}) {
      const landing = await input.land({ agent: input.agent, ...await machine.capture(), ...options })
      if (landing.kind === "landed") machine.base = landing.base
      return landing
    },
    async merge(conflict) {
      const { work, base } = await machine.capture()
      await receive(conflict.pack)
      const merged = await input.run(["git", `--git-dir=${gitDir}`, "merge-tree", "--write-tree", "--no-messages", "--name-only", `--merge-base=${base}`, work, conflict.base], { cwd: tree.root })
      await git(["read-tree", "-m", "-u", work, merged.stdout.split("\n")[0]!])
      machine.base = conflict.base
    },
  }
  return machine
}

/** The real store of the agent's session `a`, which receives the records of its landings. */
export function landingRecorder(home: Project) {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(join(home.stateRoot, ".."))))
  const writer = createSessionFactWriter({ sessionId: "a", writer: asAsyncEventWriter(store) })
  return {
    store, writer, record: { writer, conversationId: "conversation", sessionIds: ["a", "child"] },
    /** The recorded landings, as the readers of a session's edits see them. */
    landings: async () => (await getSessionFileEdits(asAsyncEventReadSurface(store), "a")).landings(),
    [Symbol.dispose](): void {
      writer.dispose()
      store.close()
    },
  }
}

export const LINES = Array.from({ length: 12 }, (_, index) => `line ${index + 1}\n`).join("")

/** The lines of `lines.txt` with one line changed. */
export const withLine = (line: number, text: string, from = LINES): string => from.split("\n").map((current, index) => index === line - 1 ? text : current).join("\n")
