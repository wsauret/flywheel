import { realpath } from "node:fs/promises"
import { HashMap, Option } from "effect"
import { dirname, resolve, sep } from "node:path"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import { backgroundLauncher } from "../../../infra/process-supervisor.js"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { gitSubcommandIndex } from "../../agent-runtime/tools/bash/policy/bash-command-parts.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"
import type { RepositoryObserver } from "../../module-contract/module-seams.js"
import { owningChat } from "../../session/metadata/session-metadata-projection.js"
import { parseReviewFact, recordSource, retireSharedSource, type ReviewChange } from "./facts.js"
import { sameGeneration } from "./generation.js"
import { heldReview } from "./state.js"
import { advance, observeShared, prepareAdd, prepareRemoval, requireCurrent } from "./transitions.js"

export type ReviewSource = Extract<ReviewChange, { type: "review.source.recorded" }>["payload"]

const log = Log.create({ service: "review" })
const uncertain = "Some Git changes could not be isolated to this session."
const unverified = "A publication could not be verified. Only confirmed session changes are included."
const partial = "Some agent files did not land in a checkout owned by this session."
const changesHead = new Set(["commit", "rebase", "merge", "cherry-pick", "am", "revert", "pull", "reset", "switch", "checkout"])

type Services = Pick<ModuleProcessServices, "eventWriter" | "projectionReader"> & {
  readonly directories: Pick<ModuleProcessServices["directories"], "projectRoot">
  readonly launcher: Pick<ModuleProcessServices["launcher"], "spawnOwned">
}

function operations(cwd: string, commands: readonly (readonly string[] | undefined)[]) {
  return commands.flatMap<{ kind: string; cwd: string; args: readonly string[] }>(args => {
    if (!args) return [{ kind: "unknown", cwd, args: [] }]
    const index = gitSubcommandIndex(args)
    const name = args[index]
    if (!name || !(name === "worktree" || changesHead.has(name))) return []
    let directory = cwd
    for (let i = 0; i < index; i++) {
      // SAFETY: gitSubcommandIndex skipped both the option and its argument before finding a command.
      if (args[i] === "-C") directory = resolve(directory, args[++i]!)
      else if (args[i] === "-c") i++
      else return [{ kind: "unknown", cwd, args: [] }]
    }
    if (name !== "worktree") return [{ kind: name, cwd: directory, args: [] }]
    const kind = args[index + 1]
    return kind === "add" || kind === "remove" ? [{ kind, cwd: directory, args: args.slice(index + 2) }] : []
  })
}

function contains(source: ReviewSource, path: string) {
  return path === source.checkout || path.startsWith(source.checkout + sep)
}

/** A landing names files, not their checkout. Index the latest active segment
 *  of each checkout across chats, without reading each chat on every landing. */
async function landingDestinations(reader: Services["projectionReader"], paths: readonly string[]) {
  const key = "review-active-checkouts"
  const claims = await heldProjection(reader, key, () => createEventProjection<HashMap.HashMap<string, ReviewSource>>(reader, {
    name: key, factTypes: ["review.source.recorded"],
    initialState: () => HashMap.empty(),
    draft: state => state,
    reduce(state, event) {
      const fact = parseProjectionFact(event, parseReviewFact)
      if (fact.type !== "review.source.recorded" || fact.payload.ownerSessionId !== event.sessionId) return state
      const source = fact.payload
      if (!source.published) return HashMap.set(state, source.checkout, source)
      // A delayed publication of an older segment cannot retire its successor.
      const current = Option.getOrUndefined(HashMap.get(state, source.checkout))
      return current?.id === source.id ? HashMap.remove(state, source.checkout) : state
    },
  })).replay()
  return new Set(paths.map(path => {
    let directory = dirname(path)
    while (true) {
      const source = Option.getOrUndefined(HashMap.get(claims, directory))
      const parent = dirname(directory)
      if (source) return source
      if (parent === directory) break
      directory = parent
    }
    return undefined
  }))
}

/** Serialize identity observations across the project, not the commands. */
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
  function observe<T>(actor: string, task: (owner: string) => Promise<T>, captured?: string) {
    return lane.run(async () => {
      if (stop.signal.aborted) return
      const owner = captured ?? (await owningChat(projectionReader, actor))?.id
      if (!owner) return
      try {
        return await task(owner)
      } catch {
        await warn(owner, uncertain)
      }
    }).catch(() => { log.warn("review ownership unavailable", { sessionId: actor }) })
  }
  async function update(source: ReviewSource, actor: string) {
    if (!await sameGeneration(source)) throw new Error("Checkout unavailable")
    const current = await advance(access, source, actor)
    if (current !== source) await save(source.ownerSessionId, current)
  }
  const observer: Required<RepositoryObserver> = {
    async checkout({ sessionId, cwd, commands }) {
      const work = operations(cwd, commands)
      if (!work.length) return
      const settle = await observe(sessionId, async owner => {
        const actions: (() => Promise<void>)[] = []
        for (const item of work) {
          if (item.kind === "unknown") {
            await warn(owner, uncertain)
            continue
          }
          if (item.kind === "add") {
            const add = await prepareAdd(access, item.cwd, item.args)
            if (!add) {
              await warn(owner, uncertain)
              continue
            }
            const claims = pending.get(add.checkout) ?? new Set<string>()
            claims.add(owner)
            pending.set(add.checkout, claims)
            actions.push(async () => {
              if (pending.get(add.checkout) === claims) pending.delete(add.checkout)
              // The shell status can belong to a later command.
              const source = claims.size === 1 && await add.created(owner, sessionId)
              if (source) await save(owner, source)
              else await warn(owner, uncertain)
            })
            continue
          }
          const removing = item.kind === "remove"
          const path = removing ? item.args.find(arg => !arg.startsWith("-")) : "."
          if (!path) continue
          const directory = await realpath(resolve(item.cwd, path))
          const source = (await history(owner)).sources.findLast(entry => contains(entry, directory))
          if (!source || source.published) {
            if (removing || ["switch", "checkout", "reset"].includes(item.kind)) continue
            const shared = await observeShared(access, directory)
            if (shared) actions.push(async () => {
              const result = await shared()
              if (result && !(await history(owner)).sources.some(entry => entry.commonDir === result.commonDir && entry.commits.includes(result.commit))) {
                await warn(owner, uncertain)
              }
            })
            continue
          }
          await requireCurrent(access, source)
          if (removing) {
            const removed = await prepareRemoval(access, source)
            if (removed) actions.push(async () => {
              if (await removed()) await save(owner, { ...source, published: true })
            })
          } else actions.push(async () => {
            const latest = (await history(owner)).sources.find(entry => entry.id === source.id)
            if (latest && !latest.published) await update(latest, sessionId)
          })
        }
        if (!actions.length) return
        return async () => {
          await observe(sessionId, async () => {
            for (const action of actions) await action()
          }, owner)
        }
      })
      return settle || undefined
    },
    async publication(event) {
      await observe(event.sessionId, async owner => {
        if (event.kind === "failed") return warn(owner, unverified)
        if (!event.commonDir) return warn(owner, uncertain)
        const commonDir = await realpath(event.commonDir)
        const sources = (await history(owner)).sources.filter(source => source.commonDir === commonDir)
        const checkout = await realpath(event.checkout).catch(() => event.checkout)
        if (event.kind === "selected") {
          const source = sources.findLast(item => !item.published && contains(item, checkout))
          if (!source || !await sameGeneration(source)) return warn(owner, uncertain)
          return
        }
        if (event.kind !== "verified" || sources.some(item => item.published && item.head === event.commit)) return
        const source = sources.findLast(item => !item.published && contains(item, checkout) && item.head === event.commit && item.commits.includes(event.commit))
        if (!source) return warn(owner, uncertain)
        await save(owner, { ...source, published: true })
        if (sources.findLast(item => item.checkout === source.checkout) === source && await sameGeneration(source)) {
          await save(owner, { ...source, id: `${source.id.split(":")[0]}:${source.head}`, actorSessionId: event.sessionId,
            start: source.head, upstream: source.head, commits: [] })
        }
      })
    },
    async landing({ sessionIds, applied, complete }) {
      const actor = sessionIds[0]
      if (!actor || (complete && !applied.length)) return
      await observe(actor, async owner => {
        let incomplete = !complete
        if (applied.length) {
          for (const source of await landingDestinations(projectionReader, applied)) {
            if (!source || !await sameGeneration(source)) incomplete = true
            else if (source.ownerSessionId !== owner) {
              await retireSharedSource(eventWriter, source, uncertain)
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
