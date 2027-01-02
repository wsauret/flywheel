import { realpath } from "node:fs/promises"
import { dirname, resolve, sep } from "node:path"
import { HashMap } from "effect"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import { resolveCanonicalPathWithMissingTail } from "../../../infra/platform/files/canonical-path.js"
import { containingGitEntry, isLinkedWorktree, readGitMetadata } from "../../../infra/platform/git-metadata.js"
import { backgroundLauncher } from "../../../infra/process-supervisor.js"
import { gitSubcommandIndex } from "../../agent-runtime/tools/bash/policy/bash-command-parts.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"
import type { RepositoryObserver } from "../../module-contract/module-seams.js"
import { owningChat } from "../../session/metadata/session-metadata-projection.js"
import { activeClaims, landingDestinations } from "./claims.js"
import { generationOf, recordReview, recordSource, retireSharedSource, type ReviewChange } from "./facts.js"
import { sameGeneration } from "./generation.js"
import { heldReview } from "./state.js"
import { advance, isCurrent, prepareAdd, prepareRemoval, unclaimedCheckout, watchCommits, watchProject, type CommitsMade } from "./transitions.js"

export type ReviewSource = Extract<ReviewChange, { type: "review.source.recorded" }>["payload"]

const log = Log.create({ service: "review" })
const unverified = "A publication could not be verified. Only confirmed session changes are included."
const partial = "Some agent files did not land in a checkout owned by this session."

type Services = Pick<ModuleProcessServices, "eventWriter" | "projectionReader"> & {
  readonly directories: Pick<ModuleProcessServices["directories"], "projectRoot">
  readonly launcher: Pick<ModuleProcessServices["launcher"], "spawnOwned">
}

type Operation = { readonly kind: "unknown" } | { readonly kind: "add" | "remove" | "head"; readonly cwd: string; readonly args: readonly string[] }

function operations(cwd: string, commands: readonly (readonly string[] | undefined)[]): Operation[] {
  const found = commands.flatMap<Operation>(args => {
    if (!args) return [{ kind: "unknown" }]
    const index = gitSubcommandIndex(args)
    let directory = cwd
    for (let i = 0; i < index; i++) {
      // SAFETY: gitSubcommandIndex skipped both the option and its argument before finding a command.
      if (args[i] === "-C") directory = resolve(directory, args[++i]!)
      else if (args[i] === "-c") i++
      else return [{ kind: "unknown" }]
    }
    if (args[index] !== "worktree") return [{ kind: "head", cwd: directory, args: [] }]
    const kind = args[index + 1]
    return kind === "add" || kind === "remove" ? [{ kind, cwd: directory, args: args.slice(index + 2) }] : []
  })
  // Several commands in one checkout need one look at it.
  return [...new Map(found.map(item => [JSON.stringify(item), item])).values()]
}

function contains(source: ReviewSource, path: string) {
  return path === source.checkout || path.startsWith(source.checkout + sep)
}

/** Serialize identity observations across the project, not the commands. What the session may have done outside the
 *  checkouts that it owns is recorded as unclaimed. Review reads from Git whether any of it is left out. */
export function createReviewOwnership({ directories, projectionReader, eventWriter, launcher }: Services) {
  const lane = createOrderedLane()
  const stop = new AbortController()
  const access = { projectRoot: directories.projectRoot, run: ownedCommandRunner(backgroundLauncher(launcher)), signal: stop.signal }
  const pending = new Map<string, Set<string>>()
  const history = (id: string) => heldReview(projectionReader, id).replay()
  const save = (owner: string, value: ReviewSource | string) => recordSource(eventWriter, owner, value)
  async function warn(owner: string, message: string) {
    if (!(await history(owner)).warnings.includes(message)) await save(owner, message)
  }
  const unavailable = (sessionId: string, step: string) => { log.warn("review ownership unavailable", { sessionId, step }) }
  function observe<T>(actor: string, step: string, task: (owner: string) => Promise<T>, captured?: string) {
    return lane.run(async () => {
      if (stop.signal.aborted) return
      const owner = captured ?? (await owningChat(projectionReader, actor))?.id
      if (owner) return await task(owner)
    }).catch(() => { unavailable(actor, step) })
  }

  async function update(source: ReviewSource, actor: string) {
    if (!await sameGeneration(source)) throw new Error("Checkout unavailable")
    const current = await advance(access, source, actor)
    if (current !== source) await save(source.ownerSessionId, current)
  }
  /** Adds what the session did in a checkout that it owns. False when the branch cannot follow it, which leaves the
   *  checkout apart from its record, and Review says so. */
  const follow = (source: ReviewSource, actor: string) => update(source, actor).then(() => true, () => false)
  const activeSource = async (owner: string, path: string) =>
    (await history(owner)).sources.findLast(source => !source.published && contains(source, path))

  async function keepCommits(owner: string, made: CommitsMade | undefined) {
    if (!made) return
    const { sources, unclaimed } = await history(owner)
    const known = new Set([...sources, ...unclaimed.commits].flatMap(({ commits }) => commits))
    const [first, ...rest] = made.commits.filter(commit => !known.has(commit))
    if (first) await recordReview(eventWriter, owner, { type: "review.commits.unclaimed", payload: { commonDir: made.commonDir, checkout: made.checkout, commits: [first, ...rest] } })
  }
  async function keepCheckout(owner: string, checkout: string, commonDir: string) {
    const found = await unclaimedCheckout(access, checkout, commonDir)
    if (!(await history(owner)).unclaimed.checkouts.some(({ id }) => id === found.id)) {
      await recordReview(eventWriter, owner, { type: "review.checkout.unclaimed", payload: found })
    }
  }

  type Settle = () => Promise<void>
  async function watchAdd(owner: string, actor: string, { cwd, args }: Extract<Operation, { cwd: string }>): Promise<Settle | undefined> {
    const add = await prepareAdd(access, cwd, args)
    if (!add) return
    const claims = pending.get(add.checkout) ?? new Set<string>()
    claims.add(owner)
    pending.set(add.checkout, claims)
    return async () => {
      if (pending.get(add.checkout) === claims) pending.delete(add.checkout)
      if (!await add.added()) return
      const source = claims.size === 1 ? await add.created(owner, actor).catch(() => undefined) : undefined
      if (!source) return keepCheckout(owner, add.checkout, add.commonDir)
      await save(owner, source)
      await follow(source, actor)
    }
  }
  async function watchRemoval(owner: string, { cwd, args }: Extract<Operation, { cwd: string }>): Promise<Settle | undefined> {
    const path = args.find(arg => !arg.startsWith("-"))
    const source = path && await activeSource(owner, await resolveCanonicalPathWithMissingTail(resolve(cwd, path)))
    if (!source || !await isCurrent(access, source)) return
    const removed = await prepareRemoval(access, source)
    return removed && (async () => {
      if (await removed()) await save(owner, { ...source, published: true })
    })
  }
  async function watchHead(owner: string, actor: string, { cwd }: Extract<Operation, { cwd: string }>): Promise<Settle> {
    // An earlier part of the same command can create the directory.
    const before = await activeSource(owner, await resolveCanonicalPathWithMissingTail(cwd))
    const moved = before && !await isCurrent(access, before)
    const made = await watchCommits(access, cwd)
    return async () => {
      const source = await activeSource(owner, await resolveCanonicalPathWithMissingTail(cwd))
      if (!source || moved || !await follow(source, actor)) await keepCommits(owner, await made())
    }
  }
  /** For a command whose place only the shell knows, looks at what changed in the project. */
  async function watchAnywhere(owner: string, actor: string): Promise<Settle> {
    const settle = await watchProject(access, (await history(owner)).sources.filter(source => !source.published).map(source => source.commonDir))
    return async () => {
      for (const { before, ...made } of await settle()) {
        const { commonDir, checkout } = made
        const source = await activeSource(owner, checkout)
        if (source ? before === undefined || (before === source.head && await follow(source, actor))
          : pending.has(checkout) || HashMap.has(await activeClaims(projectionReader), checkout)) continue
        if (before === undefined) await keepCheckout(owner, checkout, commonDir)
        await keepCommits(owner, made)
      }
    }
  }

  const observer: Required<RepositoryObserver> = {
    async checkout({ sessionId, cwd, commands }) {
      const work = operations(cwd, commands)
      if (!work.length) return
      const settle = await observe(sessionId, "command", async owner => {
        const settles: Settle[] = []
        // One part that cannot be observed takes nothing from the others.
        const attempt = async (task: () => Promise<Settle | undefined | void>) => {
          const next = await task().catch(() => { unavailable(sessionId, "command") })
          if (next) settles.push(next)
        }
        for (const item of work) {
          if (item.kind === "add") await attempt(() => watchAdd(owner, sessionId, item))
          else if (item.kind === "remove") await attempt(() => watchRemoval(owner, item))
          else if (item.kind === "head") await attempt(() => watchHead(owner, sessionId, item))
        }
        if (work.some(item => item.kind === "unknown")) await attempt(() => watchAnywhere(owner, sessionId))
        if (!settles.length) return
        return async () => {
          await observe(sessionId, "settle", async () => {
            for (const finish of settles) await finish().catch(() => { unavailable(sessionId, "settle") })
          }, owner)
        }
      })
      return settle || undefined
    },
    async publication(event) {
      await observe(event.sessionId, "publication", async owner => {
        if (event.kind === "failed") return warn(owner, unverified)
        const entry = containingGitEntry(event.checkout)
        const common = event.commonDir ?? (entry && readGitMetadata(entry)?.commonDir)
        if (!common) return
        const commonDir = await realpath(common)
        const checkout = await realpath(event.checkout).catch(() => event.checkout)
        const sources = (await history(owner)).sources.filter(source => source.commonDir === commonDir)
        const current = sources.findLast(item => !item.published && contains(item, checkout))
        if (event.kind !== "verified") {
          // The edits in a main checkout can be anybody's. Its commits are observed when they are made.
          const metadata = entry && readGitMetadata(entry)
          if (metadata && isLinkedWorktree(metadata) && !(current && await sameGeneration(current))) await keepCheckout(owner, await realpath(dirname(entry)), commonDir)
          return
        }
        if (sources.some(item => item.published && item.head === event.commit)) return
        const source = current?.head === event.commit && current.commits.includes(event.commit) ? current : undefined
        if (!source) return keepCommits(owner, { commonDir, checkout, commits: [event.commit] })
        await save(owner, { ...source, published: true })
        if (sources.findLast(item => item.checkout === source.checkout) === source && await sameGeneration(source)) {
          await save(owner, { ...source, id: `${generationOf(source)}:${source.head}`, actorSessionId: event.sessionId,
            start: source.head, upstream: source.head, commits: [] })
        }
      })
    },
    async landing({ sessionIds, applied, complete }) {
      const actor = sessionIds[0]
      if (!actor || (complete && !applied.length)) return
      await observe(actor, "landing", async owner => {
        let incomplete = !complete
        if (applied.length) {
          for (const source of await landingDestinations(projectionReader, applied)) {
            if (!source || !await sameGeneration(source)) incomplete = true
            else if (source.ownerSessionId !== owner) {
              await retireSharedSource(eventWriter, source)
              incomplete = true
            } else if (source.actorSessionId !== actor) await save(owner, { ...source, actorSessionId: actor })
          }
        }
        if (incomplete) await warn(owner, partial)
      })
    },
  }
  return { ...observer, async dispose() { await lane.settled(); stop.abort() } }
}
