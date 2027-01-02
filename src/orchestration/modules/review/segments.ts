import { basename, dirname } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { generationOf, type ReviewSource } from "./facts.js"
import type { Git } from "./git/git-run.js"
import { commitsSince, droppedSince, firstParents, hasLanded, historySince, isAncestor, isMade, isRebased, isSwitch, othersRebased, read, type Move, type Moves, type Place, type Push, type Row } from "./transitions.js"

/** Who did the work, and what the session has in the repository already. */
export interface Worker {
  readonly owner: string
  readonly actor: string
  readonly sources: readonly ReviewSource[]
}

/** How many commits one source names. */
const NAMED_MAX = 200

function sourceOf({ owner, actor }: Worker, { commonDir, checkout }: Pick<Place, "commonDir" | "checkout">, id: string, upstream: string, head: string, commits: readonly string[]): ReviewSource {
  return {
    id, ownerSessionId: owner, actorSessionId: actor, repositoryId: new Bun.CryptoHasher("sha256").update(commonDir).digest("hex"),
    label: basename(dirname(commonDir)), commonDir, checkout, start: upstream, upstream, head, commits, published: false,
  }
}

/** A checkout where the session works, with nothing of its own yet. */
export const claimOf = (worker: Worker, place: Place, head: string) =>
  sourceOf(worker, place, `${place.generation}:${crypto.randomUUID()}`, head, head, [])

/** Parts of one line, each of commits of one kind, the newest first. It ends at the first commit that is of none. */
function partsOf(rows: readonly Row[], own: ReadonlySet<string>, contested: ReadonlySet<string>) {
  const parts: { readonly shared: boolean; readonly rows: Row[] }[] = []
  for (const row of rows) {
    const shared = contested.has(row.commit)
    // The first commit of a repository has nothing to compare it with.
    if (!row.parents.length || (!shared && !own.has(row.commit))) break
    const last = parts.at(-1)
    if (last?.shared === shared) last.rows.push(row)
    else parts.push({ shared, rows: [row] })
  }
  return parts
}

/** Follows a checkout through the moves of one command, and answers the sources that changed.
 *
 *  `makerOf` says for a move that made a commit whether the command can have made it, and whether it is the only one. Each
 *  commit that only this command can have made is the session's, whatever branch it is on. The session's work in the checkout is the
 *  unbroken line of its commits that ends at HEAD. So an amend, a rebase, a squash or a reset leaves only the last version.
 *  The work on a branch that the command left stays as it was. A merge brings in the work of others on its second side, and
 *  that side is then what the session builds on. */
export async function followMoves(git: Git, worker: Worker, place: Place, { start, moves }: Moves, makerOf: (move: Move) => "own" | "shared" | undefined): Promise<ReviewSource[]> {
  const before = worker.sources.filter(({ shared, commonDir }) => !shared && commonDir === place.commonDir)
  const changed = new Map<string, ReviewSource>()
  const put = (source: ReviewSource) => {
    changed.delete(source.id)
    changed.set(source.id, source)
  }
  const own = new Set(before.filter(source => generationOf(source) === place.generation && !source.published).flatMap(({ commits }) => commits))
  const contested = new Set<string>()
  for (const move of moves) {
    const maker = isMade(move) && !own.has(move.commit) ? makerOf(move) : undefined
    if (maker) (maker === "shared" ? contested : own).add(move.commit)
  }
  const standing = (head: string) => [...before.filter(({ id }) => !changed.has(id)), ...changed.values()]
    .findLast(source => generationOf(source) === place.generation && !source.published && !source.shared && source.head === head)
  const isOwnSide = async (row: Row) => {
    const known = new Set([...own, ...before.flatMap(({ commits }) => commits)])
    return (await commitsSince(git, row.parents[0] ?? "", row.parents[1] ?? "", NAMED_MAX + 1)).every(commit => known.has(commit))
  }

  async function settle(from: string, to: string, last: boolean) {
    const current = standing(from)
    const rows = to === from && current ? [] : await firstParents(git, to)
    if (!rows.length && current) {
      if (last) put(current)
      return
    }
    const parts = partsOf(rows, own, contested)
    const top = parts[0]?.shared === false ? parts.shift() : undefined
    const line = top?.rows.map(({ commit }) => commit).toReversed() ?? []
    // The known part was read when it was made.
    const known = current && line.includes(current.head) ? current : undefined
    let upstream = known?.upstream ?? top?.rows.at(-1)?.parents[0] ?? to
    let commits = known ? [...known.commits] : []
    for (const row of top?.rows.toReversed().slice(known ? line.indexOf(known.head) + 1 : 0) ?? []) {
      const [, merged, ...more] = row.parents
      if (merged && !more.length && await isAncestor(git, upstream, merged)) upstream = merged
      else if (merged && (more.length || !await isOwnSide(row))) {
        if (commits.length) {
          const rest = sourceOf(worker, place, `${place.generation}:${crypto.randomUUID()}`, upstream, row.parents[0] ?? upstream, commits)
          put(rest)
        }
        upstream = row.commit
        commits = []
        continue
      }
      commits.push(row.commit)
    }
    for (const { shared, rows: [newest, ...older] } of parts) {
      if (!newest || worker.sources.some(source => source.commits.includes(newest.commit))) continue
      const oldest = older.at(-1) ?? newest
      const part = sourceOf(worker, place, `${shared ? "shared" : place.generation}:${newest.commit}`, oldest.parents[0] ?? newest.commit, newest.commit, [newest, ...older].map(({ commit }) => commit).toReversed())
      put(shared ? { ...part, shared } : part)
    }
    // Pushed work can have reached the commit under another id, as after a squash on the remote.
    const kept = current && current.commits.length > 0 && !known && ((current.pushed && !commits.length) || await isAncestor(git, current.head, to))
    const next = sourceOf(worker, place, current && !kept ? current.id : `${place.generation}:${crypto.randomUUID()}`, upstream, to, commits)
    if (commits.length || (current && !kept) || (last && place.linked)) put(known?.pushed ? { ...next, pushed: true } : next)
  }

  let from = start
  let to = start
  const stretches: (readonly [from: string, to: string])[] = []
  for (const move of moves) {
    if (isSwitch(move)) {
      stretches.push([from, to])
      from = move.commit
    }
    to = move.commit
  }
  stretches.push([from, to])
  if (moves.some(isRebased)) {
    for (const [first, last] of stretches) for (const commit of await othersRebased(git, first, last, own)) own.delete(commit)
  }
  for (const [index, [first, last]] of stretches.entries()) {
    const isLast = index === stretches.length - 1
    if (first !== last || isLast) await settle(first, last, isLast)
  }
  const isNew = (source: ReviewSource) => !isDeepStrictEqual(worker.sources.find(({ id }) => id === source.id), source)
  const live = [...changed.values()].at(-1)
  const result = [...changed.values()].filter(isNew)
  // The last source of a checkout is the one that holds its edits.
  const latest = worker.sources.findLast(source => generationOf(source) === place.generation)
  if (live && !isNew(live) && (result.length || latest?.id !== live.id)) result.push(live)
  return result
}

/** The commits that a push brought to its remote for the first time. */
async function newOnRemote(git: Git, { old, head, beside }: Push): Promise<string | undefined> {
  const rows = await firstParents(git, head, ["--not", ...(old === undefined ? [] : [old]), ...await beside()])
  return rows.at(-1)?.parents[0]
}

/** Where the pushed work starts when the push brought in a branch that was on the remote already, which others can have
 *  pushed. */
async function afterForeignMerges(git: Git, { head, beside }: Push, base: string, known: ReadonlySet<string>): Promise<string> {
  let held: readonly string[] | undefined
  for (const { commit, parents: [, merged] } of await firstParents(git, head, [`^${base}`])) {
    if (!merged || known.has(merged)) continue
    held ??= await beside()
    if (!await read(git, ["rev-list", "--max-count=1", merged, "--not", ...held])) return commit
  }
  return base
}

/** The sources as they are after a push that took commits off its branch. A source keeps what the remote still has. One
 *  with nothing left is the place where it ended, which a worktree that still stands there builds on. */
async function afterDrop(git: Git, sources: readonly ReviewSource[], { ref, old, head }: Push): Promise<ReadonlyMap<string, ReviewSource>> {
  const changed = new Map<string, ReviewSource>()
  const onRemote = sources.filter(({ published, pushed, commits }) => (published || pushed) && commits.length > 0)
  if (old === undefined || !onRemote.length) return changed
  const dropped = await droppedSince(git, old, head)
  for (const source of onRemote) {
    if (!dropped.has(source.head) || await hasLanded(git, source.upstream, source.head, ref)) continue
    const commits = source.commits.filter(commit => !dropped.has(commit))
    const end = commits.at(-1)
    const { pushed: _pushed, ...rest } = source
    changed.set(source.id, end === undefined ? { ...rest, start: source.head, upstream: source.head, commits, published: false }
      : source.published ? { ...source, id: `push-${end}`, head: end, commits, replaces: [source.id] } : { ...source, head: end, commits })
  }
  return changed
}

interface Run {
  readonly kind: "own" | "shared"
  readonly upstream: string
  readonly head: string
  /** The newest first. */
  readonly commits: readonly string[]
}

/** The parts of a pushed range that are not others' work, the oldest first. A commit of the line counts with all that it
 *  merged. So a merge of a branch that holds the work of others is theirs. */
function runsOf(history: readonly Row[], base: string, head: string, kindOf: (commits: readonly string[]) => Run["kind"] | undefined): Run[] {
  const rows = new Map(history.map(row => [row.commit, row]))
  const line: Row[] = []
  for (let row = rows.get(head); row; row = rows.get(row.parents[0] ?? "")) line.unshift(row)
  const seen = new Set<string>()
  const steps = line.map(row => {
    const commits: string[] = []
    const open = [row.commit]
    for (let commit = open.pop(); commit !== undefined; commit = open.pop()) {
      const found = rows.get(commit)
      if (!found || seen.has(commit)) continue
      seen.add(commit)
      commits.push(commit)
      open.push(...found.parents)
    }
    return { row, commits, kind: kindOf(commits) }
  })
  const first = steps[0]?.kind
  if (steps.every(({ kind }) => kind === first)) return first ? [{ kind: first, upstream: base, head, commits: history.map(({ commit }) => commit) }] : []
  const runs: Run[] = []
  let last: Run["kind"] | undefined
  for (const { row, commits, kind } of steps) {
    const [parent, merged] = row.parents
    // A merge of what the remote had already brings the work of others to this line, and none of the session.
    const isOnlyJoin = merged !== undefined && commits.length === 1
    const run = runs.at(-1)
    if (!kind || !parent || isOnlyJoin) last = undefined
    else if (run && kind === last) runs[runs.length - 1] = { ...run, head: row.commit, commits: [...commits, ...run.commits] }
    else {
      runs.push({ kind, upstream: parent, head: row.commit, commits })
      last = kind
    }
  }
  return runs
}

/** Whose work a push can hold. */
export interface PushCredit {
  /** Whether another chat recorded the commit as its own. */
  readonly isOthers: (commit: string) => boolean
  /** A command of another chat can have made the push as well. */
  readonly contested?: boolean
}

/** Credits the commits of one push to the session, and answers the sources that changed.
 *
 *  A push to a line that others build on settles its commits for good, in one source that takes the place of those that
 *  made them. A push of a branch of the session leaves the branch open, because the session can still rewrite it. What
 *  another chat made stays with that chat (ARCH-RUNTIME-114). */
export async function creditPush(git: Git, worker: Worker, place: Pick<Place, "commonDir" | "checkout">, push: Push, { isOthers, contested = false }: PushCredit): Promise<ReviewSource[]> {
  const { old, head } = push
  if (old === head) return []
  const before = worker.sources.filter(({ shared, commonDir }) => !shared && commonDir === place.commonDir)
  const forward = old !== undefined && await isAncestor(git, old, head)
  const dropped = forward ? new Map<string, ReviewSource>() : await afterDrop(git, before, push)
  const sources = before.map(source => dropped.get(source.id) ?? source)
  const changed = [...dropped.values()]
  const isSettled = (commit: string) => sources.some(source => source.published && source.commits.length > 0 && source.head === commit)
  if (isSettled(head)) return changed
  const open = sources.filter(({ published, commits }) => !published && commits.length > 0)
  const touched = open.filter(({ commits }) => commits.includes(head))
  let settles = forward
  if (forward) for (const { upstream } of touched) settles &&= await isAncestor(git, old, upstream)
  if (!settles && touched.length) return [...changed, ...touched.flatMap(source => source.pushed ? [] : [{ ...source, pushed: true }])]
  const known = new Set(sources.flatMap(({ commits }) => commits))
  const base = !settles ? await newOnRemote(git, push) : touched.length || old === undefined ? old : await afterForeignMerges(git, push, old, known)
  if (base === undefined) return changed
  const runs = runsOf(await historySince(git, base, head), base, head, commits =>
    commits.some(commit => !known.has(commit) && isOthers(commit)) ? undefined : contested && !commits.every(commit => known.has(commit)) ? "shared" : "own")
  const own = runs.filter(run => run.kind === "own" && !isSettled(run.head))
  const range = new Set(own.flatMap(({ commits }) => commits))
  const replaces: string[] = []
  const rest: ReviewSource[] = []
  for (const source of open) {
    const covered = source.commits.findLastIndex(commit => range.has(commit))
    if (covered < 0) continue
    const end = source.commits[covered] ?? source.head
    const isLatest = sources.findLast(other => generationOf(other) === generationOf(source)) === source
    if (end === source.head) replaces.push(source.id)
    if (end !== source.head || isLatest) {
      rest.push({ ...source, id: end === source.head ? `${generationOf(source)}:${crypto.randomUUID()}` : source.id,
        start: end, upstream: end, commits: source.commits.slice(covered + 1) })
    }
  }
  const sourceOfRun = (run: Run, id: string) => sourceOf(worker, place, id, run.upstream, run.head, run.commits.slice(0, NAMED_MAX).toReversed())
  const settled = own.map((run, index): ReviewSource => ({ ...sourceOfRun(run, `push-${run.head}`), published: true, ...(index === 0 && replaces.length ? { replaces } : {}) }))
  const shared = runs.flatMap((run): ReviewSource[] => {
    const id = `shared:${run.head}`
    return run.kind === "own" || worker.sources.some(source => source.id === id) ? [] : [{ ...sourceOfRun(run, id), shared: true }]
  })
  return [...changed, ...settled, ...shared, ...rest]
}