import { existsSync } from "node:fs"
import { dirname, isAbsolute, resolve, sep } from "node:path"
import { HashMap, Option } from "effect"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import { resolveCanonicalPathWithMissingTail } from "../../../infra/platform/files/canonical-path.js"
import { backgroundLauncher } from "../../../infra/process-supervisor.js"
import { gitSubcommandIndex } from "../../agent-runtime/tools/bash/policy/bash-command-parts.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"
import type { RepositoryObserver } from "../../module-contract/module-seams.js"
import { owningChat } from "../../session/metadata/session-metadata-projection.js"
import { othersCommits, reviewClaims } from "./claims.js"
import { generationOf, recordSources, type ReviewSource } from "./facts.js"
import { claimOf, creditPush, followMoves, type Worker } from "./segments.js"
import { heldReview } from "./state.js"
import { canMake, headLog, historyGit, movesAfter, placeOf, projectRepositories, pushedTo, pushesSince, pushTarget, read, wasHead, watchProject, type Move, type Place, type Push, type PushTarget } from "./transitions.js"
import { createWindows } from "./windows.js"

const log = Log.create({ service: "review" })

type Services = Pick<ModuleProcessServices, "eventWriter" | "projectionReader"> & {
  readonly directories: Pick<ModuleProcessServices["directories"], "projectRoot">
  readonly launcher: Pick<ModuleProcessServices["launcher"], "spawnOwned">
}

/** `cwd` is undefined when only the shell knows the place. */
type Operation = { readonly cwd: string | undefined } & (
  /** Changes files or the index, and no commit. */
  | { readonly kind: "touch"; readonly cwd: string }
  /** Can move HEAD. `name` is the Git command. */
  | { readonly kind: "head"; readonly name: string }
  /** `path` is undefined when only the shell knows it. */
  | { readonly kind: "add"; readonly path: string | undefined }
  | { readonly kind: "push"; readonly target: PushTarget }
)

const TOUCHES = new Set(["add", "apply", "clean", "mv", "restore", "rm", "stash"])

/** The path that `git worktree add` names. */
function addedPath(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ""
    if (arg === "--") return args[i + 1]
    if (arg === "-b" || arg === "-B" || arg === "--reason") i++
    else if (!arg.startsWith("-")) return arg
  }
  return undefined
}

/** A directory that a command names from `cwd`. An empty name stands for one that only the shell knows. */
function directoryFrom(cwd: string | undefined, path: string): string | undefined {
  if (path === "" || (cwd === undefined && !isAbsolute(path))) return undefined
  return resolve(cwd ?? "", path)
}

/** What the Git commands of a call can do to repositories. */
export function operations(cwd: string, commands: readonly (readonly string[])[]): Operation[] {
  const found = commands.flatMap<Operation>(args => {
    const index = gitSubcommandIndex(args)
    let directory: string | undefined = cwd
    let isPlaced = true
    for (let i = 0; i < index; i++) {
      // SAFETY: gitSubcommandIndex skipped both the option and its argument before finding a command.
      if (args[i] === "-C") directory = directoryFrom(directory, args[++i]!)
      else if (args[i] === "-c") i++
      // Another option, such as --git-dir, can name another repository.
      else isPlaced = false
    }
    if (!isPlaced) directory = undefined
    const name = args[index] ?? ""
    const rest = args.slice(index + 1)
    if (name === "push") {
      const target = pushTarget(rest)
      return target ? [{ kind: "push", cwd: directory, target }] : []
    }
    // A change of files in an unknown place names no checkout to claim.
    if (TOUCHES.has(name)) return directory === undefined ? [] : [{ kind: "touch", cwd: directory }]
    if (name !== "worktree") return [{ kind: "head", cwd: directory, name }]
    const path = rest[0] === "add" ? addedPath(rest.slice(1)) : undefined
    return path === undefined ? [] : [{ kind: "add", cwd: directory, path: directoryFrom(directory, path) }]
  })
  // The same command in one checkout needs one look at it.
  return [...new Map(found.map(item => [JSON.stringify(item), item])).values()]
}

/** A directory of a command, as it was before the command. */
interface Before {
  readonly directory: string
  readonly place: Place | undefined
  /** Only the command that adds the checkout names it. */
  readonly added: boolean
  /** The Git commands that can move HEAD there. */
  readonly names: readonly string[]
}

interface Pushing {
  /** Undefined when only the shell knows the directory. */
  readonly before: Pick<Before, "directory" | "place"> | undefined
  /** The repositories where it can run. */
  readonly commonDirs: readonly string[]
  readonly target: PushTarget
}

/** What a running command can do, as the commands of other chats have to know it. */
interface Work {
  readonly names: readonly string[]
  readonly pushing: readonly Pushing[]
}

interface Command {
  readonly owner: string
  readonly actor: string
  /** When it started, in milliseconds. */
  readonly since: number
  /** Each with the last move of HEAD before the command. */
  readonly heads: readonly (Before & { readonly last: Move | undefined })[]
  readonly pushing: readonly Pushing[]
  readonly touched: readonly string[]
  /** What it does in places that only the shell knows. */
  readonly unplaced: {
    readonly names: readonly string[]
    readonly adds: boolean
    readonly project: Awaited<ReturnType<typeof watchProject>>
  } | undefined
}

/** How likely a command made a push. */
const NO = 0
/** Its checkout is gone, or only the shell knew what it pushed. */
const POSSIBLE = 1
/** What it pushes was at the pushed commit then. */
const LIKELY = 2

const pushesOf = (commonDir: string) => `${commonDir}\0pushes`
const unplacedIn = (commonDir: string) => `${commonDir}\0unplaced`
const unique = <T>(items: Iterable<T>) => [...new Set(items)]

/** Records what each chat does in the project's repositories, from the Git commands of its agents.
 *
 *  A commit belongs to the chat whose command made it in the checkout of that command, or pushed it. Git's own logs say
 *  which commits those are, and the command says which of them it can have made. When commands of two chats can have made
 *  the same commit or push, it belongs to neither (ARCH-RUNTIME-114). A command waits only for the read of where HEAD is,
 *  and the records of all commands are made one after another. */
export function createReviewOwnership({ directories, projectionReader, eventWriter, launcher }: Services) {
  const lane = createOrderedLane()
  const stop = new AbortController()
  let observedSince = Date.now()
  /** The chats that recorded from when on their pushes are observed. */
  const covered = new Set<string>()
  const access = { projectRoot: directories.projectRoot, run: ownedCommandRunner(backgroundLauncher(launcher)), signal: stop.signal }
  const windows = createWindows<Work>()
  const unavailable = (sessionId: string, step: string) => { log.warn("review ownership unavailable", { sessionId, step }) }
  const chatOf = async (sessionId: string) => (await owningChat(projectionReader, sessionId))?.id
  const workerOf = async (owner: string, actor: string): Promise<Worker> =>
    ({ owner, actor, sources: (await heldReview(projectionReader, owner).replay()).sources })
  const save = (sources: readonly ReviewSource[]) => recordSources(eventWriter, sources)

  /** One step that fails takes nothing from the others. */
  const attempt = (sessionId: string, step: string, task: () => Promise<void>) => task().catch(() => { unavailable(sessionId, step) })
  const observe = (sessionId: string, step: string, task: () => Promise<void>) => lane.run(async () => {
    if (!stop.signal.aborted) await attempt(sessionId, step, task)
  })

  /** Whether every command of the chat was observed. */
  const isObserved = ({ createdAt = "" }: { readonly createdAt?: string }) => Date.parse(createdAt) > observedSince

  /** Remembers from when on the pushes of the chat are observed, so that the fill does not judge them again. */
  async function cover(chat: { readonly id: string; readonly createdAt?: string }, since: number) {
    if (covered.has(chat.id)) return
    const history = await heldReview(projectionReader, chat.id).replay()
    if (!history.filled && history.observedSince === Infinity) await recordSources(eventWriter, [], { sessionId: chat.id, ...(isObserved(chat) ? {} : { since }) })
    covered.add(chat.id)
  }

  /** Remembers that the chat works in a linked worktree, so that the edits there are its own while no other chat does. */
  async function claim(owner: string, actor: string, place: Place | undefined) {
    if (!place?.linked) return
    const worker = await workerOf(owner, actor)
    if (worker.sources.some(source => generationOf(source) === place.generation)) return
    await save([claimOf(worker, place, await read(historyGit(access, place.checkout), ["rev-parse", "--verify", "HEAD"]))])
  }

  async function claimAll(owner: string, actor: string, paths: Iterable<string>) {
    const places = new Map<string, Place>()
    for (const directory of new Set(paths)) {
      const place = await placeOf(access, directory)
      if (place) places.set(place.checkout, place)
    }
    for (const place of places.values()) await claim(owner, actor, place)
  }

  /** The checkout of a directory after the command, when it is the one from before or one that the command made. */
  async function placeAfter({ directory, place: before }: Pick<Before, "directory" | "place">) {
    const place = existsSync(directory) ? await placeOf(access, directory) : undefined
    // A directory whose own checkout is gone can lie in another one.
    return !place || before?.checkout.startsWith(place.checkout + sep) ? undefined : { place, isNew: place.generation !== before?.generation }
  }

  /** The commits that Git commands named `names` can have made. Commands of other chats in `places` can contest them. */
  const makerIn = (owner: string, names: readonly string[], places: readonly string[]) => (move: Move) =>
    !canMake(names, move) ? undefined
      : places.some(place => windows.othersAt(place, owner, move.at).some(other => canMake(other.names, move))) ? "shared" : "own"

  async function follow(owner: string, actor: string, place: Place, moves: readonly Move[], before: Parameters<typeof movesAfter>[1], makerOf: ReturnType<typeof makerIn>) {
    const found = movesAfter(moves, before)
    if (!found) return
    if (!found.moves.length) return claim(owner, actor, place)
    await save(await followMoves(historyGit(access, place.checkout), await workerOf(owner, actor), place, found, makerOf))
  }

  type LogOf = (directory: string, name?: string) => Promise<readonly Move[]>

  /** How likely one of the commands made the push. The log of HEAD or of the branch that it pushes tells it. */
  async function likelihood(pushing: readonly Pushing[], commonDir: string, push: Push, logOf: LogOf): Promise<number> {
    let found = NO
    for (const { before, commonDirs, target } of pushing) {
      const names = pushedTo(target, push.ref)
      if (!commonDirs.includes(commonDir) || names?.length === 0) continue
      const after = before && await placeAfter(before)
      if (after && after.place.commonDir !== commonDir) continue
      for (const name of names ?? ["HEAD"]) {
        const isHead = name === "HEAD" || name === "@"
        const moves = isHead && !after ? [] : await logOf(after?.place.checkout ?? commonDir, isHead ? "HEAD" : name)
        if (wasHead(moves, push.head, push.at)) return LIKELY
        if (!names || (isHead ? !after : !moves.length)) found = POSSIBLE
      }
    }
    return found
  }

  async function settle({ owner, actor, since, heads, pushing, touched, unplaced }: Command) {
    const logs = new Map<string, readonly Move[]>()
    const logOf: LogOf = async (directory, name = "HEAD") => {
      const key = `${directory}\0${name}`
      const moves = logs.get(key) ?? await headLog(historyGit(access, directory), undefined, name)
      logs.set(key, moves)
      return moves
    }
    const followed = new Set<string>()
    const places = await Promise.all(heads.map(before => placeAfter(before).catch(() => unavailable(actor, "checkout"))))
    for (const [index, before] of heads.entries()) await attempt(actor, "commits", async () => {
      const after = places[index]
      if (!after || followed.has(after.place.checkout) || (before.added && !after.isNew)) return
      const { checkout } = after.place
      followed.add(checkout)
      const here = heads.flatMap((head, at) => places[at]?.place.checkout === checkout ? head.names : [])
      await follow(owner, actor, after.place, await logOf(checkout), after.isNew ? undefined : before.last,
        makerIn(owner, [...here, ...unplaced?.names ?? []], [checkout]))
    })
    if (unplaced) await attempt(actor, "project", async () => {
      const { workers } = await reviewClaims(projectionReader)
      const moved = []
      for (const { checkout, before } of await unplaced.project.moved()) {
        if (before === undefined ? !unplaced.adds : !unplaced.names.length) continue
        // The command that names a checkout follows it.
        if (followed.has(checkout) || windows.usedSince(checkout, Math.floor(since / 1000))) continue
        const place = await placeOf(access, checkout)
        const worker = place && Option.getOrUndefined(HashMap.get(workers, place.generation))
        if (place && (worker === undefined || worker === owner)) moved.push({ place, before, isOwn: before === undefined || (place.linked && worker === owner) })
      }
      // One of several that moved can be the work of anybody, unless the command added it or only this chat works there.
      const own = moved.filter(({ isOwn }) => isOwn)
      for (const { place, before } of own.length ? own : moved.length === 1 ? moved : []) {
        await follow(owner, actor, place, await logOf(place.checkout), before === undefined ? undefined : { commit: before },
          makerIn(owner, unplaced.names, [place.checkout, unplacedIn(place.commonDir)]))
      }
    })
    if (touched.length) await attempt(actor, "checkout", () => claimAll(owner, actor, touched))
    for (const commonDir of unique(pushing.flatMap(({ commonDirs }) => commonDirs))) await attempt(actor, "pushes", async () => {
      const git = historyGit(access, commonDir)
      for (const push of await pushesSince(git, commonDir, since)) {
        const mine = await likelihood(pushing, commonDir, push, logOf)
        if (mine === NO) continue
        const theirs = await likelihood(windows.othersAt(pushesOf(commonDir), owner, push.at).flatMap(other => other.pushing), commonDir, push, logOf)
        if (theirs > mine) continue
        const checkout = pushing.find(({ before }) => before?.place?.commonDir === commonDir)?.before?.place?.checkout ?? dirname(commonDir)
        await save(await creditPush(git, await workerOf(owner, actor), { commonDir, checkout }, push,
          { isOthers: await othersCommits(projectionReader, owner), contested: theirs === mine }))
      }
    })
  }
  /** Looks at the places of a command before it runs, and shows it to the commands of other chats until `close`. */
  async function prepare(owner: string, actor: string, work: readonly Operation[]): Promise<{ readonly command: Command; readonly close: () => void }> {
    const canonical = (path: string) => resolveCanonicalPathWithMissingTail(path)
    const locate = async (path: string) => {
      const directory = await canonical(path)
      return { directory, place: await placeOf(access, directory) }
    }
    const watched = new Map<string, Pick<Before, "added" | "names">>()
    for (const item of work) {
      if (item.kind === "add" && item.path !== undefined) watched.set(item.path, watched.get(item.path) ?? { added: true, names: [] })
      else if (item.kind === "head" && item.cwd !== undefined) watched.set(item.cwd, { added: false, names: [...watched.get(item.cwd)?.names ?? [], item.name] })
    }
    const heads = await Promise.all([...watched].map(async ([path, rest]): Promise<Before> => ({ ...await locate(path), ...rest })))
    const unplacedNames = work.flatMap(item => item.kind === "head" && item.cwd === undefined ? [item.name] : [])
    const unplacedAdds = work.some(item => item.kind === "add" && item.path === undefined)
    const project = unplacedAdds || work.some(({ cwd: place }) => place === undefined) ? await projectRepositories(access) : []
    // A checkout that the command makes and removes again leaves only the repository that it was added to.
    const adding = (await Promise.all(work.flatMap(item => item.kind !== "add" ? [] : [
      item.cwd === undefined || item.path === undefined ? project : locate(item.cwd).then(({ place }) => place ? [place.commonDir] : []),
    ]))).flat()
    const pushing = (await Promise.all(work.flatMap(item => item.kind === "push" ? [item] : []).map(async ({ cwd: path, target }): Promise<Pushing> => {
      if (path === undefined) return { before: undefined, commonDirs: project, target }
      const before = await locate(path)
      return { before, commonDirs: before.place ? [before.place.commonDir] : existsSync(before.directory) ? [] : adding, target }
    }))).filter(({ commonDirs }) => commonDirs.length > 0)
    const isUnplaced = unplacedAdds || unplacedNames.length > 0
    const looked = {
      heads: await Promise.all(heads.map(async head => ({ ...head, last: head.place && !head.added ? (await headLog(historyGit(access, head.place.checkout), 1))[0] : undefined }))),
      unplaced: isUnplaced ? { names: unplacedNames, adds: unplacedAdds, project: await watchProject(access, project) } : undefined,
    }
    // Nothing can fail after this, so each window that opens also closes.
    const since = Date.now()
    const close = windows.open(unique([
      ...heads.map(({ directory, place, added }) => added ? directory : place?.checkout ?? directory),
      ...pushing.flatMap(({ commonDirs }) => commonDirs.map(pushesOf)),
      ...(isUnplaced ? project.map(unplacedIn) : []),
    ]), owner, { names: [...heads.flatMap(({ names }) => names), ...unplacedNames], pushing })
    return { command: { ...looked, owner, actor, since, pushing, touched: work.flatMap(item => item.kind === "touch" ? [item.cwd] : []) }, close }
  }

  const observer: Required<RepositoryObserver> = {
    async checkout({ sessionId, cwd, commands }) {
      const work = operations(cwd, commands)
      if (!work.length || stop.signal.aborted) return
      const touched = work.flatMap(item => item.kind === "touch" ? [item.cwd] : [])
      if (touched.length === work.length) {
        // No command waits for this, before or after it runs.
        return async () => {
          void observe(sessionId, "checkout", async () => {
            const owner = await chatOf(sessionId)
            if (owner) await claimAll(owner, sessionId, touched)
          })
        }
      }
      try {
        const chat = await owningChat(projectionReader, sessionId)
        if (!chat) return
        const { command, close } = await prepare(chat.id, sessionId, work)
        // In the lane before the command starts, and the command does not wait for it.
        if (work.some(({ kind }) => kind === "push")) void observe(sessionId, "coverage", () => cover(chat, command.since))
        return async () => {
          await observe(sessionId, "settle", () => settle(command))
          close()
        }
      } catch {
        unavailable(sessionId, "command")
        return undefined
      }
    },
    async publication(event) {
      if (event.kind === "failed") return
      await observe(event.sessionId, "publication", async () => {
        const owner = await chatOf(event.sessionId)
        if (!owner) return
        if (event.kind === "selected") return claimAll(owner, event.sessionId, [event.checkout])
        if (event.kind !== "verified") return
        const { commit } = event
        const place = await placeOf(access, event.checkout)
        const commonDir = event.commonDir ?? place?.commonDir
        if (!commonDir) return
        const worker = await workerOf(owner, event.sessionId)
        // The push itself was observed in most cases. Otherwise the remote has confirmed this one commit.
        const holders = worker.sources.filter(({ commits, shared }) => !shared && commits.includes(commit))
        if (holders.length) return save(holders.flatMap(source => source.published || source.pushed ? [] : [{ ...source, pushed: true }]))
        const git = historyGit(access, commonDir)
        const old = await read(git, ["rev-parse", "--verify", "--quiet", `${commit}^`], [0, 1, 128])
        if (old) await save(await creditPush(git, worker, { commonDir, checkout: place?.checkout ?? event.checkout }, { ref: "", old, head: commit, at: 0, beside: async () => ["--remotes"] },
          { isOthers: await othersCommits(projectionReader, owner) }))
      })
    },
    async landing({ sessionIds: [actor], applied }) {
      if (!actor || !applied.length) return
      await observe(actor, "landing", async () => {
        const owner = await chatOf(actor)
        if (owner) await claimAll(owner, actor, applied.map(path => dirname(path)))
      })
    },
  }
  return {
    ...observer, access, isObserved,
    /** Follows whether Review is on. Commands that run while it is off are not observed. */
    selectionChanged(enabled: boolean) { observedSince = enabled ? Math.min(observedSince, Date.now()) : Infinity },
    /** Runs one step while no command of the project is recorded. */
    exclusive: <T>(task: () => Promise<T>) => lane.run(task),
    async dispose() { await lane.settled(); stop.abort() },
  }
}
