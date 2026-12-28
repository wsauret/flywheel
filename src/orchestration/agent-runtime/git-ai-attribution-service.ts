import { access } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Log } from "../../infra/diagnostics/log.js"
import { createBackgroundLane } from "../../infra/diagnostics/operation-log.js"
import { coalesceRepeats } from "../../infra/diagnostics/repeat-coalescer.js"
import { processLoginShellPath, type LoginShellPath } from "../../infra/environment/login-shell-path.js"
import type { OwnedCommandRunner } from "../../infra/owned-command.js"
import { pathBelowSessions } from "../../infra/platform/files/paths.js"
import type { DaemonizingCommandOptions } from "../../infra/supervision/persistent/daemonizing-command.js"
import { withDeadline } from "../../infra/timing/with-deadline.js"
import type { GitAiAttributionStatus } from "../../protocol/git/git-ai-attribution-protocol-types.js"

const CHECKPOINT_ARGS = Object.freeze(["checkpoint", "agent-v1", "--hook-input", "stdin"])
const COMMAND_TIMEOUT_MS = 10_000
/** How long one successful start of git-ai's own service counts. The service can end while Flywheel runs, such as on
 *  `git-ai bg shutdown`. */
const SERVICE_PROOF_MS = 5 * 60_000
const DISPOSAL_DRAIN_MS = 500
const MAX_QUEUED_BYTES = 64 * 1_024 * 1_024
/** git-ai ignores each file of one checkpoint after the first 1,000. */
const MAX_CHECKPOINT_FILES = 256
const LOSS_WINDOW_MS = 60_000
const log = Log.create({ service: "git-ai-attribution" })
/** The agent name that every git-ai checkpoint of Flywheel carries: a git-ai wire value, not a name Flywheel shows. */
const GIT_AI_AGENT_NAME = "opencode"
const SAFE_ENVIRONMENT_KEYS = ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "SystemRoot", "SYSTEMROOT", "COMSPEC", "ComSpec", "PATHEXT", "LANG", "LC_ALL"] as const

interface JsonObject { readonly [key: string]: unknown }
interface Environment { readonly [key: string]: string | undefined }

/** The model and the conversation that the checkpoints of one request name. */
export interface GitAiCredit {
  readonly model: string
  readonly conversationId: string
}

/** One changed file under its canonical path. A file that is absent on a side has the text "" there. */
export interface GitAiFile {
  readonly path: string
  readonly beforeContent: string
  readonly afterContent: string
}

interface AttributionOperation {
  readonly identity: GitAiCredit
  readonly files: readonly GitAiFile[]
}

/** Why git-ai did not learn of some changed files, or of the next commit, which names no file here. */
type LossReason = "queue-full" | "git-ai-unavailable" | "service-not-started" | "checkpoint-failed" | "checkpoint-timed-out" | "launch-failed"
interface Loss { readonly files: number; readonly exitCode?: number | null }

export interface GitAiAttributionService {
  status(): GitAiAttributionStatus
  subscribe(listener: (status: GitAiAttributionStatus) => void): () => void
  checkAvailability(): Promise<GitAiAttributionStatus>
  /** Queues the report of the files that a tool call changed: for each Git work tree that holds some of them, one human
   *  checkpoint with their text before the change, then one AI checkpoint with their text after it. Never throws. */
  direct(operation: AttributionOperation): void
  /** Resolves when git-ai can record a commit: each operation queued before this call was sent, and git-ai's own service
   *  runs. Resolves also when one of them failed, and never rejects. */
  readyForCommit(): Promise<void>
  dispose(): Promise<void>
}

export interface GitAiAttributionServiceOptions {
  readonly runOwnedCommand: OwnedCommandRunner
  readonly runDaemonizingCommand: (command: readonly string[], options: DaemonizingCommandOptions) => Promise<number | undefined>
  /** Finds git-ai on the given search PATH, or on the process's own PATH when it is undefined. */
  readonly resolveExecutable?: (path: string | undefined) => string | null
  /** The PATH agent commands use. A service started from a desktop app
   *  inherits a minimal PATH that misses the user's own install directories. */
  readonly loginShellPath?: Pick<LoginShellPath, "current" | "watch">
  /** A monotonic clock in milliseconds. */
  readonly now?: () => number
}

/** Owns the one bounded FIFO checkpoint lane of a project runtime. Failures are
 *  observations only: attribution never changes a tool's result or rejection. */
export function createGitAiAttributionService(options: GitAiAttributionServiceOptions): GitAiAttributionService {
  const disposal = new AbortController()
  const lane = createBackgroundLane(log, "git-ai-attribution")
  const now = options.now ?? (() => performance.now())
  const environment = safeEnvironment(process.env)
  const loginShellPath = options.loginShellPath ?? processLoginShellPath
  const resolveExecutable = options.resolveExecutable ?? ((path) => Bun.which("git-ai", path === undefined ? undefined : { PATH: path }))
  let executable: string | undefined
  let serviceProvenAtMs = Number.NEGATIVE_INFINITY
  let queuedBytes = 0
  let accepting = true
  let availability: GitAiAttributionStatus = Object.freeze({ kind: "checking" })
  const availabilitySubscribers = new Set<(status: GitAiAttributionStatus) => void>()
  // At most one WARN for each reason in each window: the first loss, then a count of the repeats.
  const losses = coalesceRepeats<Loss>({
    windowMs: LOSS_WINDOW_MS,
    first: (reason, loss) => log.warn("git-ai did not learn of agent work", { reason, ...loss }),
    repeated: (reason, { count, events, windowMs }) => log.warn("git-ai still did not learn of agent work", { reason, repeats: count, windowMs, exitCodes: [...new Set(events.flatMap(({ exitCode }) => exitCode ?? []))] }),
  })
  const lose = (reason: LossReason, loss: Loss): void => { losses.observe(reason, loss) }

  function setAvailability(next: GitAiAttributionStatus): GitAiAttributionStatus {
    availability = Object.freeze(next)
    for (const subscriber of availabilitySubscribers) subscriber(availability)
    return availability
  }

  function resolveAvailability(): GitAiAttributionStatus {
    if (executable !== undefined) return setAvailability({ kind: "available" })
    try {
      executable = resolveExecutable(loginShellPath.current()) ?? undefined
      return setAvailability(executable === undefined
        ? { kind: "unavailable", reason: "command-not-found" }
        : { kind: "available" })
    } catch {
      return setAvailability({ kind: "unavailable", reason: "check-failed" })
    }
  }

  async function checkAvailability(): Promise<GitAiAttributionStatus> {
    return accepting ? resolveAvailability() : availability
  }

  // The login shell PATH can arrive after the startup check found nothing.
  // Before that check, it stays pending so the check reads the PATH itself.
  const stopWatchingPath = loginShellPath.watch(() => {
    if (accepting && executable === undefined && availability.kind !== "checking") resolveAvailability()
  })

  /** Starts git-ai's own background service unless it runs. That service records every report and every commit. Each
   *  git-ai command starts it too, but the container of an owned command ends what the command leaves running. */
  async function startService(command: string, files: number): Promise<void> {
    if (now() - serviceProvenAtMs < SERVICE_PROOF_MS) return
    const exitCode = await options.runDaemonizingCommand([command, "bg", "start"], {
      // The service pushes the notes itself, so it needs all that Git finds in an agent's shell command, such as the SSH agent.
      env: withSearchPath(process.env, loginShellPath.current()),
      timeoutMs: COMMAND_TIMEOUT_MS,
      signal: disposal.signal,
    }).catch(() => undefined)
    if (exitCode === 0) serviceProvenAtMs = now()
    else lose("service-not-started", { files, ...(exitCode === undefined ? {} : { exitCode }) })
  }

  /** Resolves true only when the checkpoint ran and exited 0. */
  async function sendCheckpoint(command: string, root: string, files: number, payload: JsonObject): Promise<boolean> {
    try {
      const { exitCode, timedOut } = await options.runOwnedCommand([command, ...CHECKPOINT_ARGS], {
        cwd: root,
        env: withSearchPath(environment, loginShellPath.current()),
        stdin: JSON.stringify(payload),
        timeoutMs: COMMAND_TIMEOUT_MS,
        signal: disposal.signal,
      })
      if (exitCode === 0 && !timedOut) return true
      lose(timedOut ? "checkpoint-timed-out" : "checkpoint-failed", { files, exitCode })
    } catch {
      lose("launch-failed", { files })
    }
    return false
  }

  async function report({ identity, files }: AttributionOperation): Promise<void> {
    if (executable === undefined) resolveAvailability()
    if (executable === undefined) return lose("git-ai-unavailable", { files: files.length })
    const workTrees = await filesByWorkTree(files)
    if (workTrees.size > 0) await startService(executable, files.length)
    for (const [root, held] of workTrees) {
      for (let start = 0; start < held.length; start += MAX_CHECKPOINT_FILES) {
        const batch = held.slice(start, start + MAX_CHECKPOINT_FILES)
        const paths = batch.map(({ path }) => path)
        // `human` keeps the earlier uncommitted lines from the agent, except up to three directly beside its own, which
        // git-ai's recovery gives to it. `known_human` would keep those too, but it claims that a person wrote every
        // uncredited line, also one of a formatter or a generator.
        const before = await sendCheckpoint(executable, root, batch.length, {
          type: "human",
          repo_working_dir: root,
          will_edit_filepaths: paths,
          dirty_files: Object.fromEntries(batch.map(({ path, beforeContent }) => [path, beforeContent])),
        })
        if (before) await sendCheckpoint(executable, root, batch.length, {
          type: "ai_agent",
          repo_working_dir: root,
          agent_name: GIT_AI_AGENT_NAME,
          model: identity.model,
          conversation_id: identity.conversationId,
          // git-ai reads no transcript since 1.4.0, and an older version refuses a checkpoint without the field.
          transcript: { messages: [] },
          edited_filepaths: paths,
          dirty_files: Object.fromEntries(batch.map(({ path, afterContent }) => [path, afterContent])),
        })
      }
    }
  }

  function direct(operation: AttributionOperation): void {
    if (!accepting) return
    const bytes = operation.files.reduce((sum, file) => sum + (file.path.length + file.beforeContent.length + file.afterContent.length) * 2, 0)
    if (queuedBytes + bytes > MAX_QUEUED_BYTES) return lose("queue-full", { files: operation.files.length })
    queuedBytes += bytes
    lane.runInBackground("checkpoint", async () => {
      try { await report(operation) } finally { queuedBytes -= bytes }
    })
  }

  async function readyForCommit(): Promise<void> {
    const command = executable
    if (accepting && command !== undefined) lane.runInBackground("service", () => startService(command, 0))
    await lane.settled()
  }

  async function dispose(): Promise<void> {
    if (!accepting) return
    accepting = false
    stopWatchingPath()
    // A project executor disposes this service in its stop and then ends by
    // returning, so each bound must clear its timer once the lane settles.
    const drained = await withDeadline(lane.settled(), DISPOSAL_DRAIN_MS).then(() => true, () => false)
    if (!drained) {
      disposal.abort()
      await withDeadline(lane.settled(), DISPOSAL_DRAIN_MS).catch(() => undefined)
    }
    losses.end()
    availabilitySubscribers.clear()
  }

  return Object.freeze({
    status: () => availability,
    subscribe: (listener: (status: GitAiAttributionStatus) => void) => { availabilitySubscribers.add(listener); return () => { availabilitySubscribers.delete(listener) } },
    checkAvailability,
    direct,
    readyForCommit,
    dispose,
  })
}

/** The files that a Git work tree holds, by the root of that work tree. git-ai refuses a whole checkpoint that names one
 *  file outside every repository. */
async function filesByWorkTree(files: readonly GitAiFile[]): Promise<ReadonlyMap<string, readonly GitAiFile[]>> {
  const roots = new Map<string, string | undefined>()
  const held = new Map<string, GitAiFile[]>()
  for (const file of files) {
    const directory = dirname(file.path)
    if (!roots.has(directory)) roots.set(directory, await resolveContainingRepositoryRoot(directory))
    const root = roots.get(directory)
    // Session scratch is disposable and never committed to the project's repository, but a repository that an agent
    // clones into it is an ordinary one.
    if (root === undefined || pathBelowSessions(file.path.slice(root.length)) !== undefined) continue
    const group = held.get(root)
    if (group) group.push(file)
    else held.set(root, [file])
  }
  return held
}

/** `containingRepositoryRoot` of a canonical directory, which need not exist, without a file call on this thread. */
async function resolveContainingRepositoryRoot(directory: string): Promise<string | undefined> {
  if (await access(join(directory, ".git")).then(() => true, () => false)) return directory
  const parent = dirname(directory)
  return parent === directory ? undefined : await resolveContainingRepositoryRoot(parent)
}

function safeEnvironment(source: Environment): Environment {
  const entries: Array<[string, string]> = []
  for (const key of SAFE_ENVIRONMENT_KEYS) {
    const value = source[key]
    if (value !== undefined) entries.push([key, value])
  }
  return Object.fromEntries(entries)
}

function withSearchPath(environment: Environment, path: string | undefined): Environment {
  return path === undefined ? environment : { ...environment, PATH: path }
}
