import { randomUUID } from "node:crypto"
import { FFIType } from "bun:ffi"
import { closeSync, constants, readSync } from "node:fs"
import { mkdir, readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { createKeyedLanes } from "../../../../infra/async/ordered-lane.js"
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { bindLibc } from "../../../../infra/platform/libc.js"
import { FLYWHEEL_DIR_NAME } from "../../../../infra/platform/files/project-state-directory.js"
import { errnoCode } from "../../../../infra/platform/files/system-error.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { resolveCanonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js"
import { parentPaths } from "../../../agent-runtime/tools/file-edits/project-changes.js"
import type { ToolAttributionIdentity } from "../../../agent-runtime/tools/types.js"
import { cleanEnvironment, GIT_TIMEOUT_MS, type Merge, type MergeConflict, type TreeChange, type TreeEntry } from "./git-directory.js"
import { gitDirectoryName, ownDirectoryName } from "./git-directory-names.js"
import { FileContents, publishIntoDirectory } from "./home-publication.js"
import { LandingRecord, type LandingRecordTarget, type RecordOutcome } from "./landing-record.js"
import { PrivateRepository, releaseAgent, ruledDirectory, UnlandableWork, type AgentRef, type CheckoutFacts, type DirectoryState, type IgnoreRules } from "./private-repository.js"
import { isEnvironmentFile, isForeign, isUnnameableOnWindows, setupDigests, type SetupDigests } from "./project-files.js"

const log = Log.create({ service: "cloud-machine-landing" })

/** Another writer can change a file between the merge and its publication, so the work is merged again, this often. */
const MAX_ROUNDS = 6
/** The largest file that lands. A publication holds both versions of a file in memory. */
const MAX_FILE_BYTES = 100 * 1024 * 1024
/** Packs of one group that are checked and stored at the same time. */
const CONCURRENT_PACKS = 8

/** The captured work of one agent. */
export interface AgentWork {
  /** The top directory of the agent's work tree, by any path that reaches it. */
  readonly directory: string
  /** The id of the agent's session, which names its refs. */
  readonly agent: string
  /** The state that the agent last received: a `Capture`, or the `base` of its last landing or conflict. */
  readonly base: string
  /** The commit of the agent's files as they are now. */
  readonly work: string
  /** The objects of `work` that `base` lacks, as `git pack-objects --revs --thin` writes them. */
  readonly pack: Uint8Array
  readonly record?: LandingRecordTarget
  /** Nobody can resolve a conflict of this work any more, so a conflict fails it, and the work is kept. */
  readonly final?: boolean
  /** Why the work must not land, such as the conflict markers in it. It is only kept then. */
  readonly unlandable?: { readonly reason: string; readonly files: readonly string[] }
  /** Whom Git attribution credits: the agent's latest request before the landing. */
  readonly attribution?: ToolAttributionIdentity
}

/** What became of one agent's work. In every case `published` names the files that this landing changed in the
 *  directory. A landing that is `unrecorded` gives the agent no new base, whatever its kind: the next landing covers the
 *  whole work again, and its record states also the files that the directory holds by then. A caller that asked for a
 *  record must not accept a handoff on it. The same holds for a landing whose answer a stop cut off. In both cases, land
 *  the same work again before the agent changes more: against the old base, a second change of a line that already
 *  landed conflicts with the first, and a change that the agent took back stays in the directory. */
export type Landing = { readonly published: readonly string[] } & RecordOutcome & (
  | {
    readonly kind: "landed"
    /** The base of the agent's next landing: `work`, or the old base when the landing is `unrecorded`. */
    readonly base: string
    /** Entries of the work that never land, with the reason. */
    readonly left: readonly LeftEntry[]
  }
  | {
    /** The directory holds newer changes that do not merge with the work. No file was changed, except those that
     *  `published` names, which an earlier round had already landed. When those could not be recorded, the landing is
     *  `failed` instead, because the agent would take a base that holds them. */
    readonly kind: "conflict"
    readonly conflicts: readonly MergeConflict[]
    /** The directory's files, which become the agent's base when its machine merges them into the work. */
    readonly base: string
    /** The objects of the new base that the old one lacks. */
    readonly pack: Uint8Array
  }
  | {
    readonly kind: "failed"
    readonly reason: string
    /** The files that kept the work from landing, when single files did. */
    readonly files: readonly string[]
    /** Where the work and its base are kept, whole, until the work lands or the agent is released. Absent when the work
     *  never arrived whole, when a checkout took the only objects of the base with it, and when keeping the work failed,
     *  which `reason` then says. The pack that the caller holds is then the only copy. */
    readonly kept?: { readonly gitDir: string; readonly commit: string }
  }
)

interface LeftEntry { readonly path: string; readonly reason: "ignored" | "nested_repository" }

/** One reading of a directory, which becomes the first base of the agents that start from it (ARCH-RUNTIME-105). */
export interface Capture {
  /** The directory's canonical path, which stays valid as a name after the directory is gone. */
  readonly directory: string
  /** The files. The parent of the commit holds the project's index, and the parent of that is the project's HEAD. */
  readonly commit: string
  /** The ignore rules that apply there beside its `.gitignore` files, with which a machine leaves out the same files. */
  readonly ignoreRules: IgnoreRules
  /** Entries that Git could not read, which the capture lacks. */
  readonly unread: readonly string[]
  /** The untracked environment files that stay on this computer, which the capture lacks (PI-CLOUD-006). */
  readonly withheld: readonly string[]
  readonly checkout: CheckoutFacts
  /** The paths of the project's submodules. */
  readonly submodules: readonly string[]
  readonly setup: SetupDigests
}

/** The one owner of the landings of a project's cloud machines on the project's computer (ARCH-TOOLS-096). */
export interface WorkLandings {
  /** Reads the directory once and keeps the reading as the base of each agent. Throws `UnlandableWork` for a directory
   *  that is not the top of a Git work tree with a commit. */
  capture(directory: string, agents: readonly string[]): Promise<Capture>
  /** Files that changed on the project computer since the machine's base, without private files or history.
   *  Abort the machine lease to release its directory watch. Without a lease each call reads the directory. */
  refresh(directory: string, agent: string, base: string, lease?: AbortSignal): Promise<{ readonly project: string; readonly pack: Uint8Array; readonly changed: readonly string[] } | undefined>
  /** What brings a machine to a captured commit: the objects that its image lacks, and the setup script and dependencies
   *  of the files. Only commits that this computer holds can reduce the pack. */
  startOf(directory: string, commit: string, image?: { readonly commit: string; readonly head: string }): Promise<{ readonly pack: Uint8Array; readonly setup: SetupDigests }>
  /** How many files a captured commit holds, and their size without the history. */
  measure(directory: string, commit: string): Promise<{ readonly files: number; readonly bytes: number }>
  /** Writes the whole captured commit as `pack-<name>.pack` and `.idx` into the folder `target`, and answers the name. */
  packInto(target: string, directory: string, commit: string): Promise<string>
  /** Stores work that did not land, for another machine to continue from (ARCH-RUNTIME-100). The answer is a commit of the
   *  work's files for the checkout of `start`, the capture that the agent began with, and it names the work's base as the
   *  state that later landings merge against. */
  restore(work: Pick<AgentWork, "directory" | "agent" | "base" | "work"> & { readonly pack?: Uint8Array }, start: string): Promise<string>
  /** Lands an agent's work, together with every other landing that waits for the same directory. Never rejects. */
  land(work: AgentWork): Promise<Landing>
  /** Drops everything that is kept for an agent, its unlanded work included. */
  release(directory: string, agent: string): Promise<void>
}

/** What the owner of the landings also answers about a capture that becomes an image. */
interface ImageLandings extends WorkLandings {
  /** The object id of each ordinary file in a captured commit that `picks` takes, by path. Git makes it from the exact
   *  bytes. */
  fileIds(directory: string, commit: string, picks: (path: string) => boolean): Promise<{ readonly [path: string]: string }>
}

interface WorkLandingsInput {
  /** Holds one private Git directory for each work tree, which the owner makes and keeps between runs. Only one owner may
   *  use it at a time. */
  readonly stateRoot: string
  readonly run: OwnedCommandRunner
  /** The lasting name of a work tree at a canonical path, which names its private Git directory. By default the path. */
  readonly nameOf?: (directory: string) => string
  readonly maxFileBytes?: number
  /** Whether the person allowed that an untracked environment file goes to a machine, by its path in the work tree. */
  readonly allowsEnvironmentFile?: (path: string) => boolean
}

/** A managed host runs Linux. A queued change must be visible even before the event loop delivers callbacks, so read
 *  the kernel queue directly. Any event (including overflow) ends this reading. Without full coverage, read Git again. */
function bindNotifications() {
  return bindLibc({
    inotify_init1: { args: [FFIType.i32], returns: FFIType.i32 },
    inotify_add_watch: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  })
}
let notifications: ReturnType<typeof bindNotifications>

async function watchReading(root: string, lease: AbortSignal, run: OwnedCommandRunner) {
  if (process.platform !== "linux" || lease.aborted) return
  notifications ??= bindNotifications()
  const api = notifications
  if (!api) return
  const fd = api.inotify_init1(constants.O_NONBLOCK | 0o2000000 /* O_CLOEXEC */)
  if (fd < 0) return
  const close = () => {
    lease.removeEventListener("abort", close)
    closeSync(fd)
    return undefined
  }
  // File contents, attributes, entry creation, deletion and moves, and removal or movement of the directory itself.
  const watch = (path: string) => api.inotify_add_watch(fd, Buffer.from(`${path}\0`), 0xfc6 | 0x03000000 /* ONLYDIR | DONT_FOLLOW */) >= 0
  try {
    const pending = [root]
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      if (lease.aborted || !watch(path)) return close()
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== FLYWHEEL_DIR_NAME && !(path === root && entry.name === ".git")) pending.push(join(path, entry.name))
      }
    }
    // The index controls which ignored and private files are tracked. It can live outside a linked checkout.
    const git = await run(["git", "-C", root, "rev-parse", "--absolute-git-dir"], { env: cleanEnvironment(true), timeoutMs: GIT_TIMEOUT_MS })
    if (lease.aborted || git.exitCode !== 0 || !watch(git.stdout.trimEnd())) return close()
  } catch {
    return close()
  }
  lease.addEventListener("abort", close, { once: true })
  const events = Buffer.alloc(4096)
  return {
    close: () => { if (!lease.aborted) close() },
    clean() {
      if (lease.aborted) return false
      try { readSync(fd, events) } catch (error) { return errnoCode(error) === "EAGAIN" }
      return false
    },
  }
}

interface ChatReading {
  readonly base: string
  readonly root: string
  readonly excludes: string
  readonly permissions: ReadonlyMap<string, boolean>
  readonly watch: NonNullable<Awaited<ReturnType<typeof watchReading>>>
}

export function createWorkLandings({ stateRoot, run, nameOf = (directory) => directory, maxFileBytes = MAX_FILE_BYTES, allowsEnvironmentFile = () => false }: WorkLandingsInput): ImageLandings {
  /** The files of a state that never leave this computer. */
  const withheldOf = ({ entries, tracked }: DirectoryState, permissions?: Map<string, boolean>): string[] => [...entries.keys()].filter(path => {
    if (!isEnvironmentFile(path) || tracked.has(path)) return false
    const allowed = allowsEnvironmentFile(path)
    permissions?.set(path, allowed)
    return !allowed
  })
  const readings = new WeakMap<AbortSignal, ChatReading>()
  const lanes = createKeyedLanes()
  const waiting = new Map<string, Member[]>()
  let arrivals = 0
  /** The private Git directories that hold what came with a second store. */
  const complete = new Set<string>()
  const locate = async (directory: string) => {
    const root = await resolveCanonicalMutationPath(directory)
    return { root, gitDir: join(stateRoot, gitDirectoryName(nameOf(root))) }
  }
  const open = async (gitDir: string, root: string): Promise<PrivateRepository> => {
    await mkdir(stateRoot, { recursive: true, mode: 0o700 })
    const repository = await PrivateRepository.open(gitDir, root, run)
    if (repository.unavailable || complete.has(gitDir)) return repository
    // A second store joins only before a runtime has the project, so nothing comes after the first look.
    complete.add(gitDir)
    for (const name of await readdir(stateRoot)) {
      if (ownDirectoryName(name) !== basename(gitDir) || name === basename(gitDir)) continue
      await repository.takeIn(join(stateRoot, name)).catch((error: unknown) => { log.warn("the private Git directory of a second store could not be taken in; the next runtime tries again", { error: errorMessage(error) }) })
    }
    return repository
  }
  const inTurn = async <T>(directory: string, task: (repository: PrivateRepository) => Promise<T>): Promise<T> => {
    const { root, gitDir } = await locate(directory)
    return lanes.run(gitDir, async () => task(await open(gitDir, root)))
  }

  async function landWaiting(gitDir: string, root: string): Promise<void> {
    if (!waiting.has(gitDir)) return
    // Opened also when the work tree is gone, so that the work is stored before anything needs the directory.
    const opened = await open(gitDir, root).then(repository => ({ repository }), (error: unknown) => ({ error }))
    // Taken only now, so the landings that arrived together are one group.
    const members = (waiting.get(gitDir) ?? []).toSorted((left, right) => left.arrival - right.arrival)
    waiting.delete(gitDir)
    if ("repository" in opened) await new GroupLanding(opened.repository, members.length, maxFileBytes, withheldOf).land(members)
    else for (const member of members) await member.settle({ kind: "failed", ...failure(opened.error) }, members.length)
  }

  return {
    capture: (directory, agents) => inTurn(directory, async repository => {
      // Agents wait for it, and only the reading itself uses the index of the private Git directory.
      const [state, ignoreRules, checkout, staged] = await Promise.all([repository.read(), repository.ignoreRules(), repository.facts(), repository.staged()])
      const withheld = withheldOf(state)
      const commit = await repository.snapshot(state, withheld, staged.commit)
      await repository.setRefs(agents.map(agent => ({ agent, name: "base", commit })))
      return {
        directory: repository.root, commit, ignoreRules, unread: state.unread, withheld, checkout,
        submodules: staged.submodules,
        setup: setupDigests(state.entries),
      }
    }),
    refresh: (directory, agent, base, lease) => inTurn(directory, async repository => {
      const previous = lease && readings.get(lease)
      if (previous && lease) {
        if (previous.root === repository.root && previous.base === base &&
          previous.excludes === (await repository.ignoreRules()).excludes &&
          [...previous.permissions].every(([path, allowed]) => allowsEnvironmentFile(path) === allowed) &&
          previous.watch.clean()) return undefined
        previous.watch.close()
        readings.delete(lease)
      }

      const watch = lease && await watchReading(repository.root, lease, run)
      try {
        const state = await repository.read()
        if (state.unread.length) throw new UnlandableWork("The project cannot read these files", state.unread)
        const permissions = new Map<string, boolean>()
        const withheld = withheldOf(state, permissions)
        const project = withheld.length ? await repository.commitWithoutChanges(state.tree, base, withheld) : state.commit
        const [before, after] = await repository.treesOf([base, project])
        if (!before || !after) throw new UnlandableWork("The project no longer holds the base for the chat's files")
        // The index and work tree do not cover a submodule's separate Git refs.
        if (watch && lease && ![...state.entries.values()].some(entry => entry.mode === "160000")) {
          const excludes = await readFile(join(repository.gitDir, "info", "exclude"), "utf8")
          readings.set(lease, { root: repository.root, base: before === after ? base : project, permissions, excludes, watch })
        }
        if (before === after) return undefined
        const [pack, [changes]] = await Promise.all([repository.pack(project, [base]), repository.changes([[before, after]])])
        await repository.setRefs([{ agent, name: "state", commit: project }])
        return { project, pack, changed: (changes ?? []).map(change => change.path) }
      } finally {
        if (watch && lease && !readings.has(lease)) watch.close()
      }
    }),
    startOf: (directory, commit, image) => inTurn(directory, async repository => {
      const have = image ? [image.commit, image.head] : []
      const [pack, entries] = await Promise.all([
        repository.treesOf(have).then(held => repository.pack(commit, have.filter((_, index) => held[index] !== undefined))),
        repository.entries(commit),
      ])
      return { pack, setup: setupDigests(entries) }
    }),
    measure: (directory, commit) => inTurn(directory, async repository => {
      const files = [...(await repository.entries(commit)).values()].filter(({ mode }) => mode !== "160000")
      const sizes = await repository.sizes(files.map(({ id }) => id))
      return { files: files.length, bytes: files.reduce((sum, { id }) => sum + (sizes.get(id) ?? 0), 0) }
    }),
    fileIds: (directory, commit, picks) => inTurn(directory, async repository =>
      Object.fromEntries([...await repository.entries(commit)].flatMap(([path, { mode, id }]) => mode.startsWith("100") && picks(path) ? [[path, id]] : []))),
    packInto: (target, directory, commit) => inTurn(directory, repository => repository.packInto(target, commit)),
    restore: ({ directory, agent, base, work, pack }, start) => inTurn(directory, async repository => {
      if (pack) await repository.unpack(pack, "untrusted")
      const [tree] = await repository.treesOf([work])
      if (tree === undefined) throw new UnlandableWork("The captured work is not a state that Flywheel holds")
      const commit = await repository.continuation(tree, start, base)
      await repository.setRefs([{ agent, name: "base", commit: base }, { agent, name: "work", commit }])
      return commit
    }),
    async land(work) {
      // Made before the first wait, because the lookup of a path can overtake that of an earlier landing.
      const member = memberOf(work, arrivals++)
      if (work.work === work.base && !work.unlandable) {
        await member.settle({ kind: "landed", base: work.base, left: [] }, 1)
        return member.landing
      }
      const { root, gitDir } = await locate(work.directory)
      waiting.set(gitDir, [...waiting.get(gitDir) ?? [], member])
      // An earlier turn can land this member too, so its own turn is not waited for.
      return Promise.race([member.landing, lanes.run(gitDir, () => landWaiting(gitDir, root)).then(() => member.landing)])
    },
    async release(directory, agent) {
      const { root, gitDir } = await locate(directory)
      await lanes.run(gitDir, () => releaseAgent(gitDir, root, agent, run))
    },
  }
}

/** How a landing ended, before the fields that every landing has. */
type End = Landing extends infer Any ? Any extends Landing ? Omit<Any, "published" | keyof RecordOutcome> : never : never

/** One waiting landing, and what the group did for it so far. */
interface Member {
  readonly work: AgentWork
  readonly arrival: number
  readonly published: Set<string>
  readonly record: LandingRecord
  /** What the agent changed since its base, by path. */
  changes: ReadonlyMap<string, TreeChange>
  /** Those of `changes` that the last state of the directory held without this landing. */
  held: readonly TreeChange[]
  /** Those of `changes` that were published over a file that differed from the base, so that the publication alone does
   *  not tell which part of the change the project held before. */
  readonly overlapping: Map<string, TreeChange>
  /** What became of the record, once it was written or refused. */
  recorded?: RecordOutcome
  /** Whether the private Git directory has the work under a ref. */
  stored: boolean
  rounds: number
  readonly landing: Promise<Landing>
  settle(end: End, group: number): Promise<void>
}

function memberOf(work: AgentWork, arrival: number): Member {
  const startedAt = performance.now()
  const { promise: landing, resolve } = Promise.withResolvers<Landing>()
  const member: Member = {
    work, arrival, landing, record: new LandingRecord(randomUUID(), work.base, work.record, work.attribution),
    published: new Set(), changes: new Map(), held: [], overlapping: new Map(), stored: false, rounds: 0,
    async settle(end, group) {
      const { record, published, rounds } = member
      const recorded = member.recorded ?? await record.settle(end.kind)
      DebugLog.record({
        type: "cloud_machine.landing.settled", sessionId: work.agent,
        payload: { landingId: record.id, kind: end.kind, files: published.size, rounds, group, bytes: work.pack.byteLength, durationMs: Math.round(performance.now() - startedAt) },
      })
      resolve({ ...end, published: [...published], ...recorded })
    },
  }
  return member
}

/** One member whose changes touch nothing that an earlier member of the same pass touches. */
interface Turn {
  readonly member: Member
  readonly merge: Merge
  /** What the merge would change in the directory. */
  readonly changes: readonly TreeChange[]
}

/** Lands the members of one group in their order of arrival, from as few readings of the directory as possible: one for
 *  all, and one more for each round in which another writer changed a file. */
class GroupLanding {
  /** The members that no later step may take up: they are settled, or refused. */
  readonly #done = new Set<Member>()
  readonly #refused = new Map<Member, unknown>()

  constructor(readonly repository: PrivateRepository, readonly size: number, readonly maxFileBytes: number, readonly withheldOf: (state: DirectoryState) => readonly string[]) {}

  async land(members: readonly Member[]): Promise<void> {
    const stored: Member[] = []
    for (let start = 0; start < members.length; start += CONCURRENT_PACKS) {
      await Promise.all(members.slice(start, start + CONCURRENT_PACKS).map(async member => {
        try {
          await this.repository.unpack(member.work.pack, "untrusted")
          stored.push(member)
        } catch (error) {
          this.#refuse(member, new UnlandableWork(`The captured work was refused: ${errorMessage(error)}`))
        }
      }))
    }
    await this.#each(members.filter(member => stored.includes(member)), async group => await this.#landStored(await this.#admit(group)))
    // Last, because keeping refused work can take seconds, for which no other member waits.
    for (const [member, error] of this.#refused) await this.#fail(member, error)
  }

  /** Runs one step for all members, and again for each half of them when it throws. So work that Git cannot process fails
   *  only the member that brought it, and finding it costs few readings. */
  async #each(members: readonly Member[], step: (members: readonly Member[]) => Promise<void>): Promise<void> {
    if (members.length === 0) return
    try {
      await step(members)
    } catch (error) {
      const rest = members.filter(member => !this.#done.has(member))
      if (members.length === 1) {
        for (const member of rest) this.#refuse(member, error)
        return
      }
      const half = Math.ceil(rest.length / 2)
      await this.#each(rest.slice(0, half), step)
      await this.#each(rest.slice(half), step)
    }
  }

  async #settle(member: Member, end: End): Promise<void> {
    this.#done.add(member)
    await member.settle(end, this.size)
  }

  /** Writes the member's record, once. A file that the directory held already, whole or in part, is stated with the agent's own
   *  change of it, from the base to the work. Never throws, because the files are in the directory already. */
  async #record(member: Member, kind: End["kind"]): Promise<RecordOutcome> {
    if (member.recorded) return member.recorded
    const { repository } = this
    const own = member.work.record ? [...member.overlapping.values(), ...member.held] : []
    try {
      const ids = own.flatMap(({ before, after }) => [before, after].flatMap(entry => entry ? [entry.id] : []))
      const contents = new FileContents(repository, ids, await repository.sizes(ids))
      for (const { path, before, after } of own) {
        const read = await contents.read([before, after].flatMap(entry => entry ? [entry.id] : []))
        const version = (entry: TreeEntry | undefined) => entry && { content: read.get(entry.id)! } // SAFETY: `read` holds each id that it was asked for, or throws.
        await member.record.holds(path, join(repository.root, path), version(before), version(after))
      }
    } catch (error) {
      member.record.incomplete(error)
    }
    member.recorded = await member.record.settle(kind)
    return member.recorded
  }

  #refuse(member: Member, error: unknown): void {
    this.#done.add(member)
    this.#refused.set(member, error)
  }

  async #fail(member: Member, error: unknown): Promise<void> {
    const { repository } = this
    const { base, work } = member.work
    // Without the directory, whatever else went wrong is only a consequence, such as a base that Git no longer finds.
    const { reason, files } = failure(repository.unavailable ?? error)
    for (const path of files) member.record.notApplied(path, reason)
    await this.#record(member, "failed")
    const lost = member.stored ? await repository.keep([work, base]).then(() => undefined, errorMessage) : undefined
    await this.#settle(member, {
      kind: "failed", files, reason: lost === undefined ? reason : `${reason}. Flywheel could not keep a copy of the work: ${lost}`,
      ...(member.stored && lost === undefined ? { kept: { gitDir: repository.gitDir, commit: work } } : {}),
    })
  }

  /** Keeps the stored work, then refuses what a machine may not land (ARCH-BOUNDARIES-018). */
  async #admit(members: readonly Member[]): Promise<readonly Member[]> {
    const { repository } = this
    const trees = await repository.treesOf(members.flatMap(({ work }) => [work.base, work.work]))
    const whole = members.flatMap((member, index) => {
      const [base, work] = [trees[index * 2], trees[index * 2 + 1]]
      return base !== undefined && work !== undefined ? [{ member, trees: [base, work] as const }] : []
    })
    for (const member of members) if (!whole.some(known => known.member === member)) this.#refuse(member, new UnlandableWork("The captured work or its base is not a state that Flywheel holds"))
    if (whole.length === 0) return []
    await repository.setRefs(whole.flatMap(({ member: { work } }) => [{ agent: work.agent, name: "base", commit: work.base }, { agent: work.agent, name: "work", commit: work.work }]))
    for (const { member } of whole) member.stored = true
    const changes = await repository.changes(whole.map(known => known.trees))
    const admitted: Member[] = []
    for (const [index, { member }] of whole.entries()) {
      member.changes = new Map(changes[index]?.map(change => [change.path, change]))
      const foreign = [...member.changes.keys()].filter(isForeign)
      const { unlandable } = member.work
      if (foreign.length > 0) this.#refuse(member, new UnlandableWork("The work names files that a cloud machine may not change", foreign))
      else if (unlandable) this.#refuse(member, new UnlandableWork(unlandable.reason, unlandable.files))
      else admitted.push(member)
    }
    return admitted
  }

  async #landStored(members: readonly Member[]): Promise<void> {
    let active = members
    let state = await this.#read(active)
    while (state && active.length > 0) {
      const after = await this.#pass(state, active)
      active = active.filter(member => !this.#done.has(member))
      state = after ?? await this.#read(active)
    }
  }

  /** The directory as it is now for the members that still wait. No member is the cause of a directory that cannot be
   *  read, so that fails them all at once. */
  async #read(active: readonly Member[]): Promise<DirectoryState | undefined> {
    if (active.length === 0) return undefined
    try {
      return await this.repository.read()
    } catch (error) {
      for (const member of active) this.#refuse(member, error)
      return undefined
    }
  }

  /** Merges every member with `state` and lands each whose changes are apart from those of the members before it. The
   *  others need the state after those landed, so they wait for the next pass. Answers that state, or undefined when
   *  nobody waits for it or only a new reading can tell it. Every verdict waits for the Git work that needs no other
   *  member, so none of it runs after the last one, when the caller may remove the directory. */
  async #pass(state: DirectoryState, members: readonly Member[]): Promise<DirectoryState | undefined> {
    const { repository } = this
    const merges = await repository.merge(state.commit, members.map(({ work }) => work))
    const merged = await repository.changes(merges.map(({ tree }) => [state.tree, tree]))
    const claims = new PathClaims(state.fold)
    const turns = members.flatMap((member, index): Turn[] => {
      const [merge, changes] = [merges[index]!, merged[index]!] // SAFETY: both answers hold one entry for each member, or their parsers throw.
      return claims.claim([...member.changes.keys(), ...[...changes, ...merge.conflicts].map(({ path }) => path)]) ? [{ member, merge, changes }] : []
    })
    const left = await this.#leftEntries(state, turns)
    const published = turns.flatMap(({ changes }) => changes.flatMap(({ after }) => after && after.mode !== "160000" ? [after.id] : []))
    const contents = new FileContents(repository, published, await repository.sizes(published))
    const entries = new Map(state.entries)
    const landed: TreeChange[] = []
    const ended: { readonly member: Member; readonly end: Exclude<End, { readonly kind: "failed" }>; readonly refs: readonly { readonly name: AgentRef; readonly commit: string | undefined }[] }[] = []
    let outdated = false
    for (const [index, turn] of turns.entries()) {
      const { member } = turn
      const { base, work } = member.work
      const leaves = left[index] ?? new Map<string, LeftEntry>()
      const conflicts = turn.merge.conflicts.filter(({ path }) => !leaves.has(path))
      const changes = turn.changes.filter(({ path }) => !leaves.has(path))
      member.rounds += 1
      member.held = heldChanges(member, new Set([...turn.changes, ...turn.merge.conflicts].map(({ path }) => path)), state.entries)
      try {
        const unreadable = [...turn.changes, ...turn.merge.conflicts].filter(({ path }) => !path.isWellFormed()).map(({ path }) => path)
        if (unreadable.length > 0) throw new UnlandableWork("A file name is not valid UTF-8. Rename the file", unreadable)
        if (conflicts.length > 0) {
          if (member.work.final) throw new UnlandableWork("The project has newer changes that conflict with the work", conflicts.map(({ path }) => path))
          const next = await this.#stateFor(member, state, conflicts)
          const pack = await repository.pack(next, [base])
          for (const { path } of conflicts) member.record.notApplied(path, "the project changed it too")
          ended.push({ member, end: { kind: "conflict", conflicts, base: next, pack }, refs: [{ name: "state", commit: next }] })
          continue
        }
        this.#requireHoldable(changes, contents.sizes, entries, state.fold)
        const publication = await publishIntoDirectory({ repository, entries, changes, contents, fold: state.fold, onApplied: applied => member.record.applied(applied) })
        for (const change of publication.landed) {
          member.published.add(change.path)
          const own = member.changes.get(change.path)
          if (own && (own.before?.id !== change.before?.id || own.before?.mode !== change.before?.mode)) member.overlapping.set(change.path, own)
          if (change.after) entries.set(change.path, change.after)
          else entries.delete(change.path)
        }
        landed.push(...publication.landed)
        if (publication.end.kind === "failed") throw new UnlandableWork(publication.end.reason, publication.end.files)
        if (publication.end.kind === "changed") {
          outdated = true
          if (member.rounds === MAX_ROUNDS) throw new UnlandableWork(`Files of the directory changed again before each of ${MAX_ROUNDS} attempts to land`, changes.map(({ path }) => path).filter(path => !member.published.has(path)))
          continue
        }
        for (const { path, reason } of leaves.values()) member.record.notApplied(path, reason === "ignored" ? "the project ignores it" : "it is in a nested repository")
        ended.push({ member, end: { kind: "landed", base: work, left: [...leaves.values()] }, refs: [{ name: "base", commit: work }, { name: "work", commit: undefined }, { name: "state", commit: undefined }] })
      } catch (error) {
        this.#refuse(member, error)
      }
    }
    // The files are in the directory already, so a failure to note them in the index changes no verdict.
    await repository.index(landed).catch((error: unknown) => {
      outdated = true
      log.warn("the index of a landing could not be updated", { error: errorMessage(error) })
    })
    // Before the refs move, because without its record the work must be able to land again from the old base.
    const verdicts: typeof ended = []
    for (const { member, end, refs } of ended) {
      const { unrecorded } = await this.#record(member, end.kind)
      if (unrecorded === undefined) verdicts.push({ member, end, refs })
      else if (end.kind === "landed") verdicts.push({ member, end: { ...end, base: member.work.base }, refs: [] })
      else this.#refuse(member, new UnlandableWork(`The project holds a part of the work, and the record of that could not be written: ${unrecorded}`))
    }
    // Refs that did not move only keep more objects than needed.
    await repository.setRefs(verdicts.flatMap(({ member, refs }) => refs.map(ref => ({ agent: member.work.agent, ...ref }))))
      .catch((error: unknown) => log.warn("the refs of a landing could not be moved", { error: errorMessage(error) }))
    for (const { member, end } of verdicts) await this.#settle(member, end)
    return outdated || members.every(member => this.#done.has(member)) ? undefined : repository.advance(state, landed)
  }

  /** A withheld file must neither cross nor appear to have been deleted since the machine last received it. */
  async #stateFor({ work }: Member, state: DirectoryState, conflicts: readonly MergeConflict[]): Promise<string> {
    const withheld = this.withheldOf(state)
    if (withheld.length === 0) return state.commit
    const own = conflicts.flatMap(({ path }) => withheld.includes(path) ? [path] : [])
    if (own.length > 0) throw new UnlandableWork("The project has an environment file of the same name, whose content stays on the project's computer", own)
    return this.repository.commitWithoutChanges(state.tree, work.base, withheld)
  }

  /** For each turn, the entries of the work that never come back: an ignored file that the project does not track, and
   *  anything in a nested repository, whose files no machine receives. */
  async #leftEntries(state: DirectoryState, turns: readonly Turn[]): Promise<ReadonlyMap<string, LeftEntry>[]> {
    const left = turns.map(({ changes, merge }) => {
      const nested = new Set(changes.flatMap(({ path, before, after }) => before?.mode === "160000" || after?.mode === "160000" ? [path] : []))
      const isNested = (path: string): boolean => [path, ...parentPaths(path)].some(name => nested.has(name) || state.nested.has(name) || state.entries.get(name)?.mode === "160000")
      const entries = new Map<string, LeftEntry>()
      for (const { path } of [...changes, ...merge.conflicts]) if (isNested(path)) entries.set(path, { path, reason: "nested_repository" })
      return entries
    })
    const added = turns.map(({ changes, merge }, index) => [...new Set([...changes.filter(({ after }) => after), ...merge.conflicts].map(({ path }) => path))].filter(path => !state.entries.has(path) && !state.tracked.has(path) && !left[index]?.has(path)))
    const changesRules = ({ changes }: Turn): boolean => changes.some(({ path }) => ruledDirectory(path) !== undefined)
    const mark = (index: number, ignored: ReadonlySet<string>): void => {
      for (const path of added[index] ?? []) if (ignored.has(path)) left[index]?.set(path, { path, reason: "ignored" })
    }
    // The rules of the merged files decide, so a turn that changes a rule is judged by its own.
    const plain = await this.repository.ignored(turns.flatMap((turn, index) => changesRules(turn) ? [] : added[index] ?? []), state.entries)
    for (const [index, turn] of turns.entries()) {
      if (!changesRules(turn)) mark(index, plain)
      else mark(index, await this.repository.ignored(added[index] ?? [], withChanges(state.entries, turn.changes)))
    }
    return left
  }

  /** Throws, before anything is published, for files that this computer cannot hold. */
  #requireHoldable(changes: readonly TreeChange[], sizes: ReadonlyMap<string, number>, entries: ReadonlyMap<string, TreeEntry>, fold: (path: string) => string): void {
    const large = changes.filter(({ after }) => after && (sizes.get(after.id) ?? 0) > this.maxFileBytes).map(({ path }) => path)
    if (large.length > 0) throw new UnlandableWork(`A file is larger than the limit of ${Math.floor(this.maxFileBytes / 1024 / 1024)} MB for one landed file`, large)
    const created = changes.filter(({ before, after }) => after && !before).map(({ path }) => path)
    const names = process.platform === "win32" ? created.filter(isUnnameableOnWindows) : []
    if (names.length > 0) throw new UnlandableWork("Windows cannot hold a file of this name", names)
    const twins = caseTwins(created, withChanges(entries, changes), fold)
    if (twins.length > 0) throw new UnlandableWork("Names that differ only by case are one entry in the project's file system. Rename one of them", twins)
  }
}

/** The changes of the work that the directory already holds, because the merge brings nothing for them: an earlier
 *  landing of the same work was cut off or not recorded, or someone else made the same change. */
function heldChanges(member: Member, merged: ReadonlySet<string>, entries: ReadonlyMap<string, TreeEntry>): TreeChange[] {
  return [...member.changes.values()].filter(({ path, before, after }) => {
    if (merged.has(path) || member.published.has(path) || before?.mode === "160000" || after?.mode === "160000") return false
    // The project renamed a file that it no longer has, so the change is in the renamed file, not here.
    return entries.has(path) === (after !== undefined)
  })
}

function withChanges(entries: ReadonlyMap<string, TreeEntry>, changes: readonly TreeChange[]): Map<string, TreeEntry> {
  const next = new Map(entries)
  for (const { path, after } of changes) {
    if (after) next.set(path, after)
    else next.delete(path)
  }
  return next
}

/** The paths that the members of a pass touch. Two members overlap also when one needs a directory where the other has
 *  a file, when the file system cannot tell their names apart, and when the first changes ignore rules that apply to a
 *  path of the second. */
class PathClaims {
  readonly #paths = new Set<string>()
  readonly #parents = new Set<string>()
  /** Directories whose ignore rules change. */
  readonly #ruled = new Set<string>()
  constructor(readonly fold: (path: string) => string) {}

  /** Claims the paths, and answers whether nobody before touched them. */
  claim(paths: readonly string[]): boolean {
    const names = paths.map(this.fold)
    const free = names.every(name => !this.#paths.has(name) && !this.#parents.has(name) && !["", ...parentPaths(name)].some(parent => this.#paths.has(parent) || this.#ruled.has(parent)))
    for (const name of names) {
      this.#paths.add(name)
      const ruled = ruledDirectory(name)
      if (ruled !== undefined) this.#ruled.add(ruled)
      for (const parent of parentPaths(name)) this.#parents.add(parent)
    }
    return free
  }
}

/** The created paths, and the entries beside them, that the file system would hold as one. */
function caseTwins(created: readonly string[], entries: ReadonlyMap<string, TreeEntry>, fold: (path: string) => string): string[] {
  if (created.length === 0 || fold("A") === "A") return []
  /** Each spelling that the work creates, of a file or of a directory above it, by its folded name. */
  const spellings = new Map(created.flatMap(path => [...parentPaths(path), path]).map(name => [fold(name), name]))
  const twins = new Set<string>()
  for (const path of entries.keys()) {
    for (const name of [...parentPaths(path), path]) {
      const spelling = spellings.get(fold(name))
      if (spelling !== undefined && spelling !== name) twins.add(spelling).add(name)
    }
  }
  return [...twins]
}

function failure(error: unknown) {
  return { reason: errorMessage(error), files: error instanceof UnlandableWork ? error.files.map(path => path.toWellFormed()) : [] }
}
