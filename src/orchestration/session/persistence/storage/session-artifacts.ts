/** Session-scoped filesystem artifacts: the session tree
 *  (`sessions/<id>`) and the tool-output breadcrumb tree
 *  (`agent-outputs/<id>`) of a data folder. This module is the only writer, sweeper,
 *  lister, and deleter of both.
 *
 *  Every operation walks each level relative to its parent's descriptor and
 *  follows no link, including the folder that holds the data folder, where the
 *  walk starts, so a data folder, `sessions`, `agent-outputs`, id, or in-tree
 *  component another writer replaced is refused where it stands instead of
 *  redirecting the operation out of the data folder.
 *
 *  A runner names its breadcrumb tree by the conversation it serves, which is
 *  the session id only for a runner the session owns; a subagent or a replaced
 *  conversation leaves a tree no session deletion names. Retention, not
 *  deletion, is what reclaims those: the sweep below applies one project-wide
 *  cutoff to every breadcrumb tree.
 *
 *  A session tree is deleted with its session, but a session can live for
 *  weeks. The idle scratch sweep reclaims the large scratch entries its agents
 *  stopped using before then. */

import { randomUUID } from "node:crypto"
import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { decodeGitDirectory } from "../../../../infra/platform/git-metadata.js"
import type { ContainedDirectory } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { runInTaskSlices, type TaskSliceScheduling } from "../../../../infra/process/task-scheduling.js"
import { isAbortError } from "../../../../infra/timing/abort.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { AGENT_OUTPUTS_DIR, EVENT_IGNORED_DIR, PRIVATE_COPY_RECORD, requireSessionIdComponent, SCRATCH_MUTATION_GIT_DIR, SCRATCH_MUTATIONS_DIR, savedWorkRelativeDir, SESSIONS_DIR, sessionRelativeDir, sessionScratchRelativeDir, WORKFLOWS_DIR } from "../../../../infra/platform/files/paths.js"
import { openExistingStateDirectory, stateDirLocation, type ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { removeTreeUnder, writeFileUnder } from "../../../../infra/platform/files/write-file-under.js"

const log = Log.create({ service: "session-artifacts" })

/** A breadcrumb outlives the runner that wrote it: a resumed session's durable
 *  transcript can still instruct the model to read one written before that
 *  runner exited. */
const BREADCRUMB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** Floor between two sweeps of one project. Maintenance is worth one directory
 *  walk per window, never one per runner completion. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000

/** How every operation below opens the folder that holds the data folder: Flywheel owns that
 *  component of the path, so a link put in its place is refused rather than
 *  followed into another tree. */
const OWNED_ROOT = { noFollowBase: true } as const

function breadcrumbRelativeDir(artifactScopeId: string): string {
  return `${AGENT_OUTPUTS_DIR}/${requireSessionIdComponent(artifactScopeId)}`
}

function workflowRelativeDir(workflowId: string): string {
  return `${WORKFLOWS_DIR}/${requireSessionIdComponent(workflowId)}`
}

export interface ArtifactBreadcrumbWrite {
  readonly stateDir: ProjectStateDir
  /** Identity of the runner's breadcrumb tree; exactly one path component. */
  readonly artifactScopeId: string
  /** Breadcrumb filename prefix, so one tree's files stay attributable. */
  readonly toolName: string
  readonly content: string | Uint8Array
  /** The file extension of content that is not text, such as `png`. */
  readonly extension?: string
}

/** Write one breadcrumb into its artifact scope and return its absolute path.
 * The file is owner-only, as is every directory this creates. A write that was
 * not published throws its error. An id that is not one path component, and a replaced component anywhere on the path from the data folder,
 * both throw: those are defects of the caller or attacks on the tree, never
 * conditions to degrade past. */
export function writeArtifactBreadcrumb(write: ArtifactBreadcrumbWrite): string {
  const safeTool = write.toolName.replace(/[^a-zA-Z0-9_-]/g, "_")
  const name = `${safeTool}_${breadcrumbStamp(Date.now())}_${randomUUID().slice(0, 6)}.${write.extension ?? "txt"}`
  const relativePath = `${breadcrumbRelativeDir(write.artifactScopeId)}/${name}`
  const location = stateDirLocation(write.stateDir, relativePath)
  const failure = writeFileUnder(location.baseDir, location.relativePath, write.content, { ...OWNED_ROOT, privateDirectories: true })
  if (failure) throw failure
  return join(write.stateDir, relativePath)
}

/** One session id that still owns filesystem artifacts, and which trees it owns.
 *  The breadcrumb and scratch sweeps read these flags instead of probing the
 *  disk for each tree. */
interface SessionArtifactTrees {
  readonly sessionId: string
  readonly hasSessionDir: boolean
  readonly hasBreadcrumbDir: boolean
}

/** Every session id with a session tree, a breadcrumb tree, or both, sorted. */
function sessionArtifactInventory(stateDir: ProjectStateDir): readonly SessionArtifactTrees[] {
  const sessions = childNames(stateDir, SESSIONS_DIR)
  const breadcrumbs = childNames(stateDir, AGENT_OUTPUTS_DIR)
  return [...new Set([...sessions, ...breadcrumbs])].sort().map((sessionId) => ({
    sessionId,
    hasSessionDir: sessions.has(sessionId),
    hasBreadcrumbDir: breadcrumbs.has(sessionId),
  }))
}

/** What one pass of the breadcrumb sweep did. A failure is a tree or an entry
 *  that the pass could not sweep and kept; its warning names it. */
interface BreadcrumbSweep {
  readonly trees: number
  readonly removedTrees: number
  readonly removedFiles: number
  readonly keptEntries: number
  readonly failures: number
  readonly durationMs: number
}

/** How one breadcrumb pass runs: `signal` stops it at its next turn, and
 *  `scheduling` replaces its clock and its turn in a test. */
interface BreadcrumbSweepOptions {
  readonly signal?: AbortSignal
  readonly scheduling?: TaskSliceScheduling
}

/** Delete every breadcrumb written before the retention window, in every tree of
 *  the project, and remove a tree the sweep emptied. One cutoff for the whole
 *  project: a breadcrumb expires with its age, not with the runner or session
 *  that wrote it.
 *
 *  The pass opens every breadcrumb file on the calling thread, so its time grows
 *  with their number: hundreds of milliseconds for some thousands of files. It
 *  runs in task slices that end between two trees, so other work of the thread,
 *  such as a search that a person waits for, takes its turn within milliseconds
 *  (ARCH-RUNTIME-087). An aborted `signal` ends the pass before its next tree,
 *  and the next pass sweeps the rest. It writes one `session.breadcrumbs.swept`
 *  record with what it returns, whose duration includes those turns. */
export async function sweepBreadcrumbs(stateDir: ProjectStateDir, now: number, { signal, scheduling }: BreadcrumbSweepOptions = {}): Promise<BreadcrumbSweep> {
  const started = performance.now()
  const counts = await runInTaskSlices("breadcrumb-sweep", sweepBreadcrumbTrees(stateDir, now - BREADCRUMB_RETENTION_MS, signal), scheduling)
  const swept = { ...counts, durationMs: Math.round(performance.now() - started) }
  DebugLog.record({ type: "session.breadcrumbs.swept", payload: swept })
  return swept
}

function* sweepBreadcrumbTrees(stateDir: ProjectStateDir, cutoff: number, signal?: AbortSignal): Generator<void, Omit<BreadcrumbSweep, "durationMs">> {
  const counts = { trees: 0, removedTrees: 0, removedFiles: 0, keptEntries: 0, failures: 0 }
  for (const entry of sessionArtifactInventory(stateDir)) {
    if (!entry.hasBreadcrumbDir) continue
    yield
    if (signal?.aborted) break
    counts.trees += 1
    try {
      const tree = sweepBreadcrumbTree(stateDir, entry.sessionId, cutoff)
      counts.removedFiles += tree.removed
      counts.keptEntries += tree.kept
      counts.failures += tree.failures
      if (tree.kept === 0 && removeEmptiedBreadcrumbTree(stateDir, entry.sessionId)) counts.removedTrees += 1
    } catch (err) {
      counts.failures += 1
      log.warn("breadcrumb tree sweep failed", { sessionId: entry.sessionId, error: errorMessage(err) })
    }
  }
  return counts
}
/** Remove one breadcrumb tree the sweep emptied, and leave one a runner wrote
 *  into again where it stands: this is a single directory removal against the
 *  held parent, never a recursive deletion of whatever the tree holds now.
 *  Returns whether it removed the tree. */
function removeEmptiedBreadcrumbTree(stateDir: ProjectStateDir, sessionId: string): boolean {
  const outputs = openExistingStateDirectory(stateDir, AGENT_OUTPUTS_DIR, OWNED_ROOT)
  if (!outputs) return false
  try {
    return outputs.removeEmptyChild(requireSessionIdComponent(sessionId))
  } finally {
    outputs.close()
  }
}

/** Remove the aged breadcrumbs of one tree and report how many it removed, how
 *  many entries remain, and how many of those it could not sweep. */
function sweepBreadcrumbTree(stateDir: ProjectStateDir, sessionId: string, cutoff: number) {
  const directory = openExistingStateDirectory(stateDir, breadcrumbRelativeDir(sessionId), OWNED_ROOT)
  if (!directory) return { removed: 0, kept: 0, failures: 0 }
  let removed = 0
  let kept = 0
  let failures = 0
  try {
    for (const name of directory.entryNames()) {
      if (!BREADCRUMB_NAME.test(name)) {
        kept += 1
        continue
      }
      try {
        if (directory.regularFileModifiedAt(name) < cutoff) {
          directory.removeFile(name)
          removed += 1
        } else {
          kept += 1
        }
      } catch (err) {
        kept += 1
        failures += 1
        log.warn("breadcrumb entry sweep failed", { sessionId, name, error: errorMessage(err) })
      }
    }
  } finally {
    directory.close()
  }
  return { removed, kept, failures }
}

interface ProjectSweep {
  running: boolean
  lastPassAt: number
}

export interface BreadcrumbMaintenance {
  request(): void
  /** Ends admission: every later request is ignored. A pass that runs belongs to its host, which ends it. */
  stop(): void
}

/** Create the maintenance owner for one project runtime. Every runner completion
 *  asks this coordinator, so one in-flight pass is shared across the runtime and
 *  at most one complete walk runs in each cadence window.
 *
 *  `sweep` hosts one pass of `sweepBreadcrumbs`, is called after the step that
 *  requested the pass, and resolves when the pass is done. The owner only
 *  decides when a pass runs: the project executor gives a host that runs the
 *  pass on its background Worker, so the walk never blocks the executor's event
 *  loop (ARCH-RUNTIME-011). The default host runs it on the calling thread, for
 *  a composition that has no such Worker, such as a headless task. A pass that
 *  its host fails is recorded and waits for the next window, and a pass that the
 *  host's shutdown withdrew is not a failure. */
export function createBreadcrumbMaintenance(
  stateDir: ProjectStateDir,
  sweep: (stateDir: ProjectStateDir) => Promise<void> = async (root) => { await sweepBreadcrumbs(root, Date.now()) },
): BreadcrumbMaintenance {
  const pass: ProjectSweep = { running: false, lastPassAt: 0 }
  let stopped = false
  return {
    request(): void {
      const now = Date.now()
      if (stopped || pass.running || now - pass.lastPassAt < SWEEP_INTERVAL_MS) return
      pass.running = true
      pass.lastPassAt = now
      void Promise.resolve()
        .then(() => sweep(stateDir))
        .catch((err: unknown) => {
          if (!isAbortError(err)) log.warn("breadcrumb sweep failed", { error: errorMessage(err) })
        })
        .finally(() => { pass.running = false })
    },
    stop(): void {
      stopped = true
    },
  }
}
/** A scratch entry larger than this that nobody wrote to for
 *  `SCRATCH_IDLE_DAYS` is removed, and the scratch reminder names one that a
 *  turn wrote (ARCH-TOOLS-062). Agents copy whole projects, clone
 *  repositories, and build sandbox homes in scratch and leave them; the small
 *  scripts and evidence an audit keeps stay under the limit. */
export const SCRATCH_ENTRY_LIMIT_BYTES = 100 * 1024 * 1024

/** Long enough that a session resumed after a weekend still finds its clones. */
const SCRATCH_IDLE_DAYS = 3

const GIT_TIMEOUT_MS = 30_000

/** When one scratch entry is removed: once nobody wrote to it for `idleMs`,
 *  if it holds more than `limitBytes`. Without a limit its size does not
 *  matter: an empty folder has a size on POSIX and none on Windows. */
interface ScratchRetention {
  readonly kind: "idle" | "orphaned-copy" | "mutation-git"
  readonly idleMs: number
  readonly limitBytes?: number
}

const IDLE_ENTRY: ScratchRetention = { kind: "idle", idleMs: SCRATCH_IDLE_DAYS * 24 * 60 * 60 * 1000, limitBytes: SCRATCH_ENTRY_LIMIT_BYTES }

/** A private copy writes its record last, before its command starts, and its
 *  discard removes the record first. So a copy with no record is one no
 *  landing can read: its taking ended with its process, or its discard could
 *  not remove its files. Taking a copy writes continuously, so an hour without
 *  a write is never a copy still being taken. A refresh of a reused copy also
 *  removes the record first and writes to the home from its start. */
const ORPHANED_COPY: ScratchRetention = { kind: "orphaned-copy", idleMs: 60 * 60 * 1000 }

/** A runtime's mutation Git shim folder is written once at install and only read after, so its idle age counts
 *  from install even while commands use it. The sweep therefore keeps the current runtime's folder, and the folder
 *  of every other runtime whose build or source snapshot still exists: a command that a previous build started keeps
 *  that build's shim on its PATH, and build collection removes a build only once nothing runs it. A folder whose
 *  runtime is gone, or which predates the runtime record, goes once idle. A runtime whose folder was removed
 *  installs it again at its next command. */
const MUTATION_GIT: ScratchRetention = { kind: "mutation-git", idleMs: SCRATCH_IDLE_DAYS * 24 * 60 * 60 * 1000 }

/** Spreads the file events of removing a backlog of shim folders over several passes. */
const MUTATION_GIT_REMOVALS_PER_SWEEP = 200

/** The Git shim folders under `mutation-git` that the sweep keeps: the
 *  folder of this process's own runtime (`current`), and each folder whose
 *  runtime still exists, so a command may still call its shim. The bash tool
 *  that installs the shims answers both. */
export interface MutationGitRetention {
  readonly current: string
  runtimeExists(folder: string): boolean
}

export interface ScratchSweep {
  readonly removedEntries: number
  readonly removedBytes: number
}

/** Remove every scratch entry, in every session of the project, that is larger
 *  than `SCRATCH_ENTRY_LIMIT_BYTES` and that nobody wrote to for
 *  `SCRATCH_IDLE_DAYS`. Each private copy under `mutations` is judged as its own
 *  entry, and one without its record goes after an hour, whatever its size
 *  (`ORPHANED_COPY`), as does each copy in the folder where macOS deletes them.
 *  Each runtime's Git shim folder under `mutation-git` goes
 *  once idle, whatever its size, except one whose runtime still exists, and at most
 *  `MUTATION_GIT_REMOVALS_PER_SWEEP` of them per pass (`MUTATION_GIT`). Scratch is disposable by contract
 *  (ARCH-SESSIONS-007, PI-AGENT-045), so an entry an agent still wants is one it keeps writing to.
 *  A linked worktree inside a removed entry is removed through Git first, so
 *  its repository does not keep the registration. Failures are per entry: one
 *  that cannot be measured or removed is logged and kept. */
export async function sweepIdleScratch(input: { readonly stateDir: ProjectStateDir; readonly now: number; readonly signal: AbortSignal; readonly runGit: OwnedCommandRunner; readonly mutationGit: MutationGitRetention; readonly platform?: NodeJS.Platform }): Promise<ScratchSweep> {
  let removedEntries = 0
  let removedBytes = 0
  let mutationGitRemovals = 0
  /** Answers whether the entry was removed. */
  const sweepOne = async (sessionId: string, parent: ContainedDirectory, name: string, entry: string, retention: ScratchRetention, remove: () => void = () => { parent.removeTree(name) }): Promise<boolean> => {
    input.signal.throwIfAborted()
    let use: IdleEntryUse | undefined
    try {
      use = await measureIdleEntry(join(parent.canonicalPath(), name), input.now - retention.idleMs, input.signal)
    } catch (err) {
      if (input.signal.aborted) throw err
      log.debug("scratch entry could not be measured", { sessionId, entry, error: errorMessage(err) })
      return false
    }
    if (!use || (retention.limitBytes !== undefined && use.bytes <= retention.limitBytes)) return false
    for (const worktree of use.worktrees) await removeLinkedWorktree(worktree, input.runGit, sessionId)
    try {
      remove()
    } catch (err) {
      log.warn("idle scratch entry removal failed", { sessionId, entry, error: errorMessage(err) })
      return false
    }
    removedEntries += 1
    removedBytes += use.bytes
    log.info("idle scratch entry removed", { sessionId, entry, kind: retention.kind, bytes: use.bytes, worktrees: use.worktrees.length })
    return true
  }
  const sweepMutationGit = async (sessionId: string, scratch: ContainedDirectory): Promise<void> => {
    const shims = scratch.openExistingChild(SCRATCH_MUTATION_GIT_DIR)
    if (!shims) return
    try {
      for (const name of shims.entryNames()) {
        if (mutationGitRemovals >= MUTATION_GIT_REMOVALS_PER_SWEEP) return
        if (name === input.mutationGit.current || input.mutationGit.runtimeExists(join(shims.canonicalPath(), name))) continue
        if (await sweepOne(sessionId, shims, name, `${SCRATCH_MUTATION_GIT_DIR}/${name}`, MUTATION_GIT)) mutationGitRemovals += 1
      }
    } finally {
      shims.close()
    }
  }
  const sweepCopies = async (sessionId: string, mutations: ContainedDirectory): Promise<void> => {
    const directories = new Set(mutations.directoryEntryNames())
    // Each deletion renames a copy into this folder, which makes the folder itself look written, so what an
    // interrupted deletion left in it is judged on its own.
    const ignored = directories.has(EVENT_IGNORED_DIR) ? mutations.openExistingChild(EVENT_IGNORED_DIR) : undefined
    if (ignored) {
      try {
        for (const copy of ignored.entryNames()) await sweepOne(sessionId, ignored, copy, `${SCRATCH_MUTATIONS_DIR}/${EVENT_IGNORED_DIR}/${copy}`, ORPHANED_COPY)
      } finally {
        ignored.close()
      }
    }
    for (const copy of mutations.entryNames()) {
      const quiet = (input.platform ?? process.platform) === "darwin" && directories.has(copy) && copy !== EVENT_IGNORED_DIR
      await sweepOne(sessionId, mutations, copy, `${SCRATCH_MUTATIONS_DIR}/${copy}`, directories.has(copy) && hasCopyRecord(mutations, copy) ? IDLE_ENTRY : ORPHANED_COPY, quiet ? () => { removeCopyQuietly(mutations, copy) } : undefined)
    }
  }
  const sweepSession = async (sessionId: string): Promise<void> => {
    const scratch = openExistingStateDirectory(input.stateDir, sessionScratchRelativeDir(sessionId), OWNED_ROOT)
    if (!scratch) return
    try {
      for (const name of scratch.entryNames()) {
        if (name === SCRATCH_MUTATION_GIT_DIR) {
          await sweepMutationGit(sessionId, scratch)
          continue
        }
        if (name !== SCRATCH_MUTATIONS_DIR) {
          await sweepOne(sessionId, scratch, name, name, IDLE_ENTRY)
          continue
        }
        const mutations = scratch.openExistingChild(name)
        if (!mutations) continue
        try {
          await sweepCopies(sessionId, mutations)
        } finally {
          mutations.close()
        }
      }
    } finally {
      scratch.close()
    }
  }
  for (const { sessionId, hasSessionDir } of sessionArtifactInventory(input.stateDir)) {
    if (!hasSessionDir) continue
    try {
      await sweepSession(sessionId)
    } catch (err) {
      if (input.signal.aborted) throw err
      log.warn("scratch sweep of one session failed", { sessionId, error: errorMessage(err) })
    }
  }
  return { removedEntries, removedBytes }
}

/** Removes the private copy home `name` in the folder whose file events macOS ignores (ARCH-TOOLS-104), or in place
 *  when it cannot be renamed into that folder. The folder is opened without following a link. */
function removeCopyQuietly(mutations: ContainedDirectory, name: string): void {
  let ignored: ContainedDirectory | undefined
  try {
    ignored = mutations.openChild(EVENT_IGNORED_DIR)
    mutations.renameInto(name, ignored, name)
  } catch (err) {
    log.debug("private copy is removed in place", { error: errorMessage(err) })
    ignored?.close()
    mutations.removeTree(name)
    return
  }
  try {
    ignored.removeTree(name)
  } finally {
    ignored.close()
  }
}

/** Whether the private copy home `name`, a directory, holds its record. */
function hasCopyRecord(mutations: ContainedDirectory, name: string): boolean {
  const home = mutations.openExistingChild(name)
  if (!home) return false
  try {
    return home.hasEntry(PRIVATE_COPY_RECORD)
  } finally {
    home.close()
  }
}

interface LinkedWorktree {
  readonly path: string
  /** The Git directory of the repository that registers the worktree. */
  readonly commonDir: string
}

interface IdleEntryUse {
  readonly bytes: number
  readonly worktrees: readonly LinkedWorktree[]
}

/** Sizes one entry, or answers undefined at the first write inside the idle
 *  window, since a fresh entry is kept whatever its size. A write is dated by
 *  the later of its modification and change times: an archive extraction or
 *  `cp -p` sets modification times in the past, but no tool can set the change
 *  time back. Links are measured as themselves and never followed. */
async function measureIdleEntry(root: string, cutoff: number, signal: AbortSignal): Promise<IdleEntryUse | undefined> {
  let bytes = 0
  const worktrees: LinkedWorktree[] = []
  const pending = [root]
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    signal.throwIfAborted()
    const stats = await lstat(path)
    if (Math.max(stats.mtimeMs, stats.ctimeMs) >= cutoff) return undefined
    bytes += stats.size
    if (stats.isDirectory()) {
      for (const child of await readdir(path)) pending.push(join(path, child))
    } else if (stats.isFile() && basename(path) === ".git") {
      const worktree = await linkedWorktree(path)
      if (worktree) worktrees.push(worktree)
    }
  }
  return { bytes, worktrees }
}

/** A `.git` file that points into a repository's `worktrees` directory marks a
 *  linked worktree; any other `.git` file, such as a submodule's, is not one. */
async function linkedWorktree(gitFile: string): Promise<LinkedWorktree | undefined> {
  const gitDir = decodeGitDirectory(gitFile, await readFile(gitFile, "utf8"))
  if (!gitDir) return undefined
  const registrations = dirname(gitDir)
  if (basename(registrations) !== "worktrees") return undefined
  return { path: dirname(gitFile), commonDir: dirname(registrations) }
}

/** Removes the worktree and its registration through its repository. A
 *  failure is logged only: the files go with the entry anyway, and Git prunes
 *  a registration whose worktree is gone. Forced twice, because a locked
 *  worktree that Flywheel is deleting must not keep its registration. */
async function removeLinkedWorktree(worktree: LinkedWorktree, runGit: OwnedCommandRunner, sessionId: string): Promise<void> {
  try {
    const result = await runGit(["git", "--git-dir", worktree.commonDir, "worktree", "remove", "--force", "--force", worktree.path], { timeoutMs: GIT_TIMEOUT_MS })
    if (result.exitCode !== 0) log.debug("scratch worktree registration not removed", { sessionId, exitCode: result.exitCode })
  } catch (err) {
    log.debug("scratch worktree registration not removed", { sessionId, error: errorMessage(err) })
  }
}

/** Delete one session's disposable trees: its session directory, its
 *  breadcrumb directory, and the files of its saved work. Absence of each is success. Callers delete only after
 *  the session's runner is disposed, so nothing is writing into a tree while it
 *  is walked. */
export function deleteSessionArtifacts(sessionId: string, stateDir: ProjectStateDir): void {
  removeOwnedTree(stateDir, sessionRelativeDir(sessionId))
  removeOwnedTree(stateDir, breadcrumbRelativeDir(sessionId))
  removeOwnedTree(stateDir, savedWorkRelativeDir(sessionId))
}

/** Removes only aggregate-owned resources. Member resources have their own session deletion. */
export function deleteWorkflowArtifacts(workflowId: string, stateDir: ProjectStateDir): void {
  removeOwnedTree(stateDir, workflowRelativeDir(workflowId))
  // Imported conversation resources stay here until the whole workflow settles.
  removeOwnedTree(stateDir, sessionRelativeDir(workflowId))
}

function removeOwnedTree(stateDir: ProjectStateDir, relativeDir: string): void {
  const { baseDir, relativePath } = stateDirLocation(stateDir, relativeDir)
  removeTreeUnder(baseDir, relativePath, OWNED_ROOT)
}

/** The entry names one contained directory holds, or none when it is absent. */
function childNames(stateDir: ProjectStateDir, relativeDir: string): ReadonlySet<string> {
  const directory = openExistingStateDirectory(stateDir, relativeDir, OWNED_ROOT)
  if (!directory) return new Set()
  try {
    // Directories only: a session id names a tree, and a stray regular file in
    // the parent (a retired breadcrumb layout wrote plain files here) must not
    // be swept or retired as if it were one.
    return new Set(directory.directoryEntryNames())
  } finally {
    directory.close()
  }
}

/** The timestamp keeps breadcrumb paths attributable in model-visible output.
 *  Retention reads descriptor-relative file metadata instead: the file's age is
 *  its modification time, independent of its generated display name. */
function breadcrumbStamp(at: number): string {
  return new Date(at).toISOString().replace(/[:.]/g, "-")
}

const BREADCRUMB_NAME = /_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[0-9a-f]{6}\.[a-z0-9]+$/
