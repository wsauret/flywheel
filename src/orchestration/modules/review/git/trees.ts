import { mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { readStoredContent, stageStoredAttachments, type SessionContentTextReader } from "../../../../infra/substrate/stored-images.js"
import type { AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { SCRATCH_MODULES_DIR, sessionScratchRelativeDir } from "../../../../infra/platform/files/paths.js"
import { ensurePrivateDirectoryUnder } from "../../../../infra/platform/files/private-path.js"
import { stateDirLocation, type ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import type { ChangedFile } from "../../../../protocol/git/diff/tree-model.js"
import type { ReviewComment, ReviewScope } from "../../../../protocol/modules/review/index.js"
import type { ReviewSource } from "../facts.js"
import { ancestryOf, type Ancestry } from "./ancestry.js"
import { stayed, type CheckoutOptions, type Checkouts, type CheckoutState } from "./checkouts.js"
import { isIntact, settledAs, type ReviewPoint, type TreeVersion } from "./checkpoint.js"
import { answer, COMMIT_ID, createGitReads, type GitReads, type LineCounts, type ReviewRange } from "./git-reads.js"
import { Git, GitRefused, LIST_MAX_BYTES, output } from "./git-run.js"
import { environmentsOf, holdPrivateRepository, type PrivateRepository } from "./private-repository.js"
import { changesOf, DELETED, heldIn, rawPath, replay, treeWith, versionsIn, versionsOf, pathText, type Omitted, type RawPath, type Step } from "./replay.js"

export interface FrameOptions extends CheckoutOptions {
  readonly reader: SessionContentTextReader
  readonly writer: Pick<AsyncEventWriter, "stageSessionContentNodes">
  readonly stateDir: ProjectStateDir
  /** What the readings of this process share, so that the totals and an open Review do the same work once. */
  readonly memory: Memory
}

/** Hash exactly the paths of the status check in a disposable private index, without following directories. */
async function freeze(git: Git, writer: Git, source: ReviewSource, state: CheckoutState, place: Place, options: FrameOptions) {
  const { checkout } = source
  const { head } = state
  const paths = new Set<string>()
  const deleted = new Set<string>()
  for (const { path, takes } of state.entries) if (takes !== "nothing") (takes === "file" ? paths : deleted).add(path)
  // Git lists an unignored replacement twice, once deleted and once untracked.
  for (const path of paths) deleted.delete(path)
  if (!paths.size && !deleted.size) return undefined
  await place.repository.readTree(git, place.index, head)
  if (deleted.size) await output(git, ["update-index", "-z", "--index-info"], [...deleted].map(path => `0 ${"0".repeat(head.length)}\t${path}\0`).join(""))
  // Do not consult alternates for this write. A staged blob can otherwise disappear when the project collects garbage.
  if (paths.size) await output(writer, [...await state.git.checkoutRules(), `--work-tree=${checkout}`, "update-index", "--add", "--remove", "-z", "--stdin"], [...paths].join("\0") + "\0")
  await place.repository.count([...paths].map(path => join(checkout, path)))
  if (!await stayed(options, source, state)) throw new Error("The checkout changed while reading files.")
  return (await output(git, ["write-tree"])).trim()
}

/** The tree of each commit that exists. The synthetic trees of earlier comparisons are only in scratch, which can be
 *  evicted, so `existing` has those of `trees` that are still there. */
async function endpointTrees(git: Git, ids: readonly string[], trees: readonly string[]) {
  const input = [...ids, ...trees].map(revision => {
    if (!COMMIT_ID.test(revision)) throw new GitRefused({ kind: "revision-gone", revision })
    return `${revision}^{tree}\n`
  }).join("")
  const lines = (await output(git, ["cat-file", "--batch-check=%(objectname)"], input)).split("\n")
  const treeAt = (index: number) => { const line = lines[index]; return line && COMMIT_ID.test(line) ? line : undefined }
  return {
    trees: new Map(ids.flatMap((id, index) => { const tree = treeAt(index); return tree ? [[id, tree] as const] : [] })),
    existing: new Set(trees.filter((tree, index) => treeAt(ids.length + index) === tree)),
  }
}

/** What the commits of the sources say. Git never changes what a commit id names, so it follows from `ends`. */
interface History {
  readonly ends: readonly string[]
  readonly trees: ReadonlyMap<string, string>
  readonly ancestry: Ancestry
}

/** The state without the work of the session at one upstream commit. A later comparison adds only what came after that
 *  commit, so its cost does not grow with the publications before. */
interface Fold {
  readonly tip: string
  readonly from: string
  /** The version before the session's work of each path that could not be separated. */
  readonly omit: ReadonlyMap<string, string>
  /** The ends of each source whose work is taken out, by its id. */
  readonly settled: ReadonlyMap<string, string>
}

/** What one comparison learned that the next one of the same repository can reuse. */
export interface Learned {
  /** The last finished review at that time. */
  readonly finished: number | null
  /** The result of each replay, by its inputs. */
  readonly merges: ReadonlyMap<string, { readonly tree: string; readonly omit: ReadonlyMap<string, Omitted> }>
  readonly history: History
  /** Where that comparison started, if an earlier one had taken work out. */
  readonly origin: Fold | undefined
  readonly fold: Fold
  /** The ends with which the review point could not be used. */
  readonly refused: readonly string[] | undefined
}

interface Remembered {
  learned?: Learned
  readonly counts: LineCounts
}
export type Memory = Map<string, Remembered>

const endsOf = (sources: readonly ReviewSource[], start: string | undefined) =>
  [...(start === undefined ? [] : [start]), ...sources.flatMap(source => [source.upstream, source.head])]
const endsIn = ({ upstream, head }: ReviewSource) => `${upstream} ${head}`

/** A source whose commits are gone holds nothing that can be read. History that is gone as a whole is refused, because it
 *  must not look like a review without changes. */
function present(sources: readonly ReviewSource[], trees: ReadonlyMap<string, string>) {
  return sources.filter(({ upstream, head }) => trees.has(upstream) && trees.has(head))
}

async function historyOf(git: Git, sources: readonly ReviewSource[], start: string | undefined, previous: Learned | undefined) {
  const ends = endsOf(sources, start)
  const same = previous && isDeepStrictEqual(previous.history.ends, ends) ? previous.history : undefined
  const synthetic = new Set(previous ? [...[...previous.merges.values()].map(({ tree }) => tree), previous.fold.from, ...(previous.origin ? [previous.origin.from] : [])] : [])
  for (const tree of same?.trees.values() ?? []) synthetic.delete(tree)
  // Merged trees exist only in scratch, so their reuse always needs the check.
  if (same && !synthetic.size) return { history: same, existing: new Set(same.trees.values()) }
  const { trees, existing } = await endpointTrees(git, [...new Set(ends)], [...synthetic])
  const found = present(sources, trees)
  if (start === undefined ? !found.length : !trees.has(start)) throw new GitRefused({ kind: "revision-gone", revision: start ?? ends[0] ?? "" })
  const history: History = { ends, trees, ancestry: same?.ancestry ?? await ancestryOf(git, found, start) }
  return { history, existing: existing.union(new Set(trees.values())) }
}

const unlessGone = (error: unknown) => {
  if (error instanceof GitRefused && error.refusal.kind === "revision-gone") return undefined
  throw error
}

interface Segment {
  readonly source: ReviewSource
  readonly base: string
  readonly head: string
  readonly related: boolean
  readonly incorporated: boolean
  /** The work of a pushed branch reached the history in other commits, such as a squash on the remote. */
  readonly landed: boolean
}

/** Git lists the heads of separate branches in any order, so a branch that is not merged is as old as the commit where it starts. */
const ageOf = ({ incorporated, place, start }: Ancestry["segments"][number]) => incorporated ? place : start
const agesApart = (a: number, b: number) => a === b ? 0 : b - a

/** The segments from the oldest to the newest, in whatever order they were recorded. */
async function segmentsOf(git: Git, sources: readonly ReviewSource[], { trees, ancestry }: History): Promise<Segment[]> {
  // SAFETY: the ancestry has one segment for each source that is present, and both ends of those have a tree.
  const segments = present(sources, trees).map((source, index) => ({ source, base: trees.get(source.upstream)!, head: trees.get(source.head)!, ...ancestry.segments[index]! }))
    .toSorted((a, b) => agesApart(ageOf(a), ageOf(b)) || agesApart(a.place, b.place))
  const branches = segments.filter(({ source, incorporated, base, head }) => source.pushed && !incorporated && base !== head)
  // SAFETY: a history has the tree of its tip, which is one of its ends.
  const tip = trees.get(ancestry.tip)!
  // Later work can hide in the tip that a branch landed, so the next commit that the session built on counts too.
  const starts = branches.length ? segments.filter(({ related }) => related).toSorted((a, b) => agesApart(a.start, b.start)) : []
  const held = await heldIn(git, branches.map(({ base, head, start }) => {
    const next = starts.find(other => other.start < start)
    return { base, result: head, trees: [...new Set([tip, next?.base ?? tip])] }
  }))
  const landed = new Set(branches.filter((_, index) => held[index]))
  return segments.map(segment => ({ ...segment, landed: landed.has(segment) }))
}

/** Takes the work of the segments out, the newest first. Work that the tip does not have changes nothing in it. So this
 *  also takes out what arrived there in another commit, such as a squash on the remote. */
const undo = (segments: readonly Segment[]): Step[] => segments.toReversed().map(({ base, head, incorporated }) => ({ base: head, result: base, yields: !incorporated }))

/** The version of each path that the steps cannot separate, as `choose` picks it. */
const versionsAt = (omit: ReadonlyMap<string, Omitted>, choose: (versions: Omitted) => string) =>
  [...omit].flatMap(([path, versions]) => versions.yielded ? [] : [[path, choose(versions)] as const])

/** Use the newest incorporated upstream, not the moving branch tip. The left side is that commit without the work of the
 * session. The right side also has the work that is not part of it yet.
 *
 * The left side starts at the last comparison, or else after a finished review at the review point. The segments inside
 * it are then not read. */
async function compare(git: Git, writer: Git, place: Place, options: FrameOptions, request: TreesRequest, signal: AbortSignal, ensureObjects: (files: readonly TreeVersion[]) => Promise<void>, remembered: Learned | undefined) {
  const { scope, finished, reviewed, point, checkouts } = request
  const shared = request.sources.filter(source => source.shared)
  const contested = scope === "all" ? shared : shared.filter(source => !point?.settled.has(settledAs(source)))
  const own = shared.length < request.sources.length ? request.sources.filter(source => !source.shared) : shared.map(source => ({ ...source, upstream: source.head }))
  const previous = remembered?.finished === finished ? remembered : undefined
  let refused = previous?.refused
  const intact = point && isIntact(point, own) ? point : undefined
  const sinceReview = scope === "all" ? undefined : intact
  const unreviewed = ({ settled }: ReviewPoint) => own.filter(source => !settled.has(settledAs(source)))
  const unsettled = ({ settled }: Fold) => own.filter(({ id }) => !settled.has(id))

  async function sincePoint() {
    if (!sinceReview) return undefined
    const sources = unreviewed(sinceReview)
    const ends = endsOf(sources, sinceReview.tip)
    if (isDeepStrictEqual(refused, ends)) return undefined
    refused = ends
    const found = await historyOf(git, sources, sinceReview.tip, previous).catch(unlessGone)
    // A rebase can leave the tip of the point behind. The files of all finished reviews then say the same.
    if (!found?.history.ancestry.segments.every(({ related }) => related)) return undefined
    refused = undefined
    return { ...found, sources, origin: undefined }
  }
  async function sinceLast() {
    if (!previous) return undefined
    const { origin: started, history: { ends } } = previous
    const again = isDeepStrictEqual(ends, started ? endsOf(unsettled(started), started.tip)
      : sinceReview && !previous.refused ? endsOf(unreviewed(sinceReview), sinceReview.tip) : endsOf(own, undefined))
    const origin = again ? started : previous.fold
    if (!origin) return undefined
    const recorded = new Map(own.map(source => [source.id, endsIn(source)]))
    for (const [id, was] of origin.settled) if (recorded.get(id) !== was) return undefined
    const sources = unsettled(origin)
    const found = await historyOf(git, sources, origin.tip, previous).catch(unlessGone)
    return found?.existing.has(origin.from) ? { ...found, sources, origin } : undefined
  }
  const { history, existing, sources, origin } = await sinceLast() ?? await sincePoint()
    ?? { ...await historyOf(git, own, undefined, previous), sources: own, origin: undefined }
  const pointUsed = refused ? undefined : sinceReview
  const segments = await segmentsOf(git, sources, history)
  const merges = new Map<string, { readonly tree: string; readonly omit: ReadonlyMap<string, Omitted> }>()
  async function apply(reader: Git, onto: string, steps: readonly Step[]): Promise<{ readonly tree: string; readonly omit: ReadonlyMap<string, Omitted> }> {
    const left = steps.filter(step => "versions" in step || step.base !== step.result)
    // Steps that each start at the tree before them need no replay.
    let tree: string | undefined = onto
    for (const step of left) tree = "result" in step && step.base === tree ? step.result : undefined
    if (tree !== undefined) return { tree, omit: new Map() }
    const inputs = JSON.stringify([onto, ...left.map(step => [step.base, "versions" in step ? [...step.versions] : step.result, step.yields])])
    const key = new Bun.CryptoHasher("sha256").update(inputs).digest("hex")
    const known = merges.get(key) ?? previous?.merges.get(key)
    let merged = known && (merges.has(key) || existing.has(known.tree)) ? known : undefined
    if (!merged) {
      const omit = new Map<string, Omitted>()
      merged = { tree: await replay(reader, onto, left, omit), omit }
    }
    merges.set(key, merged)
    return merged
  }
  // SAFETY: a history has the tree of its tip, which is one of its ends.
  const tip = history.trees.get(history.ancestry.tip)!
  /** The reviewed state, as steps after the undo of the segments that `from` does not hold. */
  async function finishedSteps(from: ReviewPoint | undefined): Promise<Step[]> {
    const saved = from ? [from.base, from.reviewed].map(upstream => ({ path: "", version: DELETED, upstream, ...(from.pack ? { pack: from.pack } : {}) })) : reviewed
    await ensureObjects(saved)
    const steps: Step[] = from ? [{ base: from.base, result: from.reviewed }] : [...Map.groupBy(reviewed, file => file.upstream)].map(([base, files]) =>
      ({ base, versions: new Map(files.map(file => [rawPath(file.path), file.version])) }))
    if (!saved.some(({ pack }) => pack?.mediaType === PARTIAL_PACK)) return steps
    return Promise.all(steps.map(async step => {
      const versions = "versions" in step ? step.versions : new Map([...await versionsOf(git, step.base, step.result)].map(([path, version]) => [rawPath(path), version]))
      return { base: step.base, versions: await withoutLost(git, versions) }
    }))
  }

  /** The left side, and the version before the session's work of each path that cannot be separated there. */
  async function withoutWork(): Promise<Pick<Fold, "from" | "omit">> {
    if (!origin) {
      const { tree, omit } = await apply(git, tip, [...undo(segments), ...scope === "all" ? [] : await finishedSteps(pointUsed)])
      return { from: tree, omit: new Map(versionsAt(omit, ({ last }) => last)) }
    }
    // What others did since the last comparison, with nothing of the session in it.
    const theirs = await apply(git, tip, undo(segments))
    // SAFETY: the start of a history is one of its ends.
    const { tree, omit } = await apply(git, origin.from, [{ base: history.trees.get(origin.tip)!, result: theirs.tree }])
    return { from: tree, omit: new Map([...versionsAt(theirs.omit, ({ last }) => last), ...versionsAt(omit, ({ onto }) => onto), ...origin.omit]) }
  }
  const { from: visible, omit } = await withoutWork()

  /** The tree of each checkout of the session as its files are now. */
  const frozen = new Map<string, string>()
  const edits: Step[] = []
  for (const [source, state] of checkouts) {
    const base = (state.head === source.head ? history.trees.get(source.head) : undefined) ?? (await output(git, ["rev-parse", "--verify", `${state.head}^{tree}`])).trim()
    const result = await freeze(git, writer, source, state, place, options) ?? base
    frozen.set(source.checkout, result)
    edits.push({ base, result })
  }
  // A commit can be an old version of work that the tip has in another one, so it never hides that work.
  const commits = segments.flatMap(({ incorporated, landed, base, head }): Step[] => incorporated || landed ? [] : [{ base, result: head, yields: true }])
  const added = await apply(git, tip, [...commits, ...edits])
  const to = added.tree
  // The next comparison starts here, so it must know what a finished review holds too.
  const settledBefore = origin?.settled ?? (pointUsed ? own.filter(source => pointUsed.settled.has(settledAs(source))).map(source => [source.id, endsIn(source)] as const) : [])
  const settled = segments.filter(({ source, incorporated, landed }) => landed || (incorporated && (source.published || source.pushed))).map(({ source }) => [source.id, endsIn(source)] as const)
  const fold: Fold = { tip: history.ancestry.tip, from: visible, omit, settled: new Map([...settledBefore, ...settled]) }
  const known = omit.size || added.omit.size ? await versionsOf(git, visible, to) : undefined
  /** The version before the session's work of each path that the comparison leaves out. Finish marks these paths too. */
  const inseparable = new Map([...[...added.omit].flatMap(([path, { first, yielded }]) => yielded && known?.has(path) ? [] : [[path, first] as const]), ...omit])
  const hidden = [...inseparable.keys()].flatMap(path => {
    const version = known?.get(path)
    return version ? [[rawPath(path), version] as const] : []
  })
  const from = hidden.length ? await treeWith(git, visible, hidden) : visible

  /** The version of each changed path, and the checkout that holds exactly that version. */
  async function listed() {
    const versions = known ?? await versionsOf(git, visible, to)
    const editors = new Map<string, string>()
    for (const [directory, taken] of frozen) {
      const different = taken === to ? undefined : await versionsOf(git, taken, to)
      for (const [path, version] of versions) {
        if (!different?.has(path) && version.startsWith("100")) editors.set(path, directory)
      }
    }
    return { versions, editors }
  }

  /** The files that others also changed and that cannot be separated, each from before the session's work to its newest
   *  state. Undefined without one. */
  async function inseparableFiles(reads: GitReads, versions: ReadonlyMap<string, string>) {
    const before = new Map([...inseparable].map(([path, version]) => [rawPath(path), version]))
    const after = new Map<RawPath, string>()
    if (contested.length) {
      const { trees } = await endpointTrees(git, [...new Set(endsOf(contested, undefined))], [])
      // SAFETY: a present source has the tree of both its ends.
      const pairs = present(contested, trees).map(({ upstream, head }) => ({ base: trees.get(upstream)!, result: trees.get(head)! }))
      for (const { path, before: first, after: last } of (await changesOf(git, pairs)).flat()) {
        // The session's own change of the file is shown with its own files.
        if (versions.has(pathText(path)) && !before.has(path)) continue
        if (!before.has(path)) before.set(path, first)
        after.set(path, last)
      }
      // The newest state is the one in the history that has the commits.
      for (const [path, version] of await versionsIn(git, to, [...after.keys()])) if (version !== before.get(path)) after.delete(path)
    }
    if (!before.size) return undefined
    const range = { from: await treeWith(git, to, before), to: after.size ? await treeWith(git, to, after) : to }
    const { files, folders } = answer(await reads.files(git.cwd, range, signal))
    const inside = await Promise.all(folders.map(async ({ path }) => answer(await reads.files(git.cwd, range, signal, path)).files))
    return { range, versions: await versionsOf(git, range.from, range.to), files: [...files, ...inside.flat()].filter(({ path }) => before.has(rawPath(path))) }
  }

  /** The point after the person finished all of this comparison, and the version of each path for a comparison that cannot
   *  start at the point. The reviewed state is `to` itself, so the same state compares as equal, also in a path that
   *  could not be separated. Finish can come from either scope, so this starts from the last point and not from what was
   *  shown. */
  async function finish(reader: Git) {
    // A worktree that is gone by now can have moved the start of this comparison, so its tip counts as a source too.
    // SAFETY: a comparison has at least one source.
    const atTip: ReviewSource = { ...own[0]!, id: "", upstream: history.ancestry.tip, head: history.ancestry.tip, commits: [] }
    const since = origin ? pointUsed ? { sources: unreviewed(pointUsed), start: pointUsed.tip } : { sources: own, start: undefined } : undefined
    const current = since ? (await historyOf(reader, [...since.sources, atTip], since.start, undefined)).history : history
    const all = since ? (await segmentsOf(reader, [...since.sources, atTip], current)).filter(({ source }) => source !== atTip) : segments
    const last = pointUsed ?? (intact && all.every(({ source, related, incorporated, landed }) => related && (incorporated || landed || !intact.settled.has(settledAs(source)))) ? intact : undefined)
    const rest = last ? all.filter(({ source }) => !last.settled.has(settledAs(source))) : all
    // Work below a branch that can still move must be taken out after it, so nothing later settles.
    const moving = current.ancestry.tip === history.ancestry.tip ? rest.findIndex(({ source, incorporated }) => incorporated && !source.published && source.upstream !== source.head) : 0
    const settledNow = rest.filter(({ source, related, incorporated, landed }, index) => related && (landed || (incorporated && source.published)) && (moving < 0 || index < moving))
    const base = (await apply(reader, tip, undo(rest.filter(segment => !settledNow.includes(segment))))).tree
    const versions = new Map(known ?? await versionsOf(reader, visible, to))
    // An edit that was taken back after its review is a change since that review, but none of the whole session.
    const back = scope === "all" ? reviewed.filter(({ path }) => !versions.has(path)) : []
    const now = await versionsIn(reader, to, back.map(({ path }) => rawPath(path)))
    for (const { path, version } of back) {
      const standing = now.get(rawPath(path))
      if (standing && standing !== version) versions.set(path, standing)
    }
    const upstream = await withoutSession(reader, all)
    return {
      point: { tip: history.ancestry.tip, base, reviewed: to, settled: [...settledNow.map(({ source }) => source), ...shared.filter(source => !last?.settled.has(settledAs(source)))].map(settledAs), extends: last !== undefined },
      files: [...versions].map(([path, version]) => ({ path, version, upstream })),
      trees: [upstream, base, to], tip,
    }
  }

  /** The tip without any work of the session. */
  async function withoutSession(reader: Git, work: readonly Segment[]) {
    const whole = pointUsed && await historyOf(reader, own, undefined, undefined).catch(unlessGone)
    return (await apply(reader, tip, undo(whole?.history.ancestry.tip === history.ancestry.tip ? await segmentsOf(reader, own, whole.history) : work))).tree
  }
  const learned: Learned = { finished, merges, history, origin, fold, refused }
  return { range: { from, to }, finish, listed, inseparableFiles, learned }
}

const PACK = "application/x-git-packed-objects"
/** A pack without all contents of files, because they are too large for the project store. They are only in scratch. */
const PARTIAL_PACK = `${PACK}; partial`
/** What a pack leaves out, until it is small enough. The trees alone still tell which files changed. */
const PACK_FILTERS = [[], ["--filter=blob:limit=256k"], ["--filter=blob:none"]] as const

/** The search for similar parts in large binary files can take longer than a Git process may run. */
const SMALL_DELTAS = ["-c", "core.bigFileThreshold=1m"] as const

/** The versions, with each one whose content is gone as if the file was never there. So a later change of that file shows
 *  the whole file. A version that the session still has is never gone, because the comparison wrote or found it. */
async function withoutLost(git: Git, versions: ReadonlyMap<RawPath, string>) {
  const contents = [...new Set(versions.values())].filter(isContent)
  if (!contents.length) return versions
  const lines = (await output(git, ["cat-file", "--batch-check=%(objectname)"], contents.map(version => `${version.slice(7)}\n`).join(""))).split("\n")
  const lost = new Set(contents.filter((_, index) => lines[index]?.endsWith(" missing")))
  return new Map([...versions].map(([path, version]) => [path, lost.has(version) ? DELETED : version]))
}

/** A submodule version names a commit in another repository, never an object here. */
const isContent = (version: string) => version !== DELETED && !version.startsWith("160000 ")

/** Include the synthetic upstream and selected blobs, not the repository's existing objects or other dirty files. */
function objects(files: readonly TreeVersion[]) {
  const ids = new Set<string>()
  for (const { upstream, version } of files) {
    ids.add(upstream)
    if (isContent(version)) ids.add(version.slice(7))
  }
  for (const id of ids) if (!COMMIT_ID.test(id)) throw new Error("Invalid review object")
  return [...ids].join("\n") + "\n"
}

const keepPack = (writer: Git, pack: Uint8Array) => writer.run(["index-pack", "--stdin"], 1024, [0], pack)

async function restore(git: Git, writer: Git, sessionId: string, files: readonly TreeVersion[], reader: SessionContentTextReader) {
  const packs = new Map(files.flatMap(file => file.pack ? [[file.pack.content.root, file.pack] as const] : []))
  if (!packs.size) return
  const status = await output(git, ["cat-file", "--batch-check"], objects(files))
  if (!status.includes(" missing\n")) return
  for (const pack of packs.values()) {
    const data = await readStoredContent(reader, sessionId, pack.content)
    await keepPack(writer, Buffer.from(data, "base64"))
  }
}

/** The scratch folder of Review for one repository of a session. */
function reviewHome(stateDir: ProjectStateDir, sessionId: string, repositoryId: string): string {
  const key = new Bun.CryptoHasher("sha256").update(repositoryId).digest("hex")
  const location = stateDirLocation(stateDir, `${sessionScratchRelativeDir(sessionId)}/${SCRATCH_MODULES_DIR}/review/${key}`)
  return ensurePrivateDirectoryUnder(location.baseDir, location.relativePath)
}

/** A missing hunk is not a missing quote. Read the full blobs for commented
 * sides only, once per distinct blob path. A truncated answer proves nothing
 * about the unread quotes. */
async function outdatedComments(git: Git, range: ReviewRange, comments: readonly Pick<ReviewComment, "id" | "anchor">[], files: readonly ChangedFile[]) {
  if (!comments.length) return []
  const previous = new Map(files.map(file => [file.path, file.previous]))
  const groups = Map.groupBy(comments, ({ anchor: { path, side } }) =>
    side === "new" ? `${range.to}:${path}` : `${range.from}:${previous.get(path) ?? path}`)
  const result = await git.run(["cat-file", "-z", "--batch=%(objecttype) %(objectsize)"], LIST_MAX_BYTES, [0], [...groups.keys()].join("\0") + "\0")
  const bytes = Buffer.from(result.bytes)
  const outdated: string[] = []
  let offset = 0
  for (const [path, group] of groups) {
    const missing = Buffer.from(`${path} missing\n`)
    if (bytes.subarray(offset, offset + missing.length).equals(missing)) {
      offset += missing.length
      for (const comment of group) outdated.push(comment.id)
      continue
    }
    const end = bytes.indexOf(10, offset)
    if (end < 0) break
    const [type, length] = bytes.toString("ascii", offset, end).split(" ")
    const next = end + 1 + Number(length)
    if (bytes[next] !== 10) break
    const text = type === "blob" ? bytes.toString("utf8", end + 1, next) : ""
    const contents = `\n${text}${text.endsWith("\n") ? "" : "\n"}`
    for (const { id, anchor } of group) {
      if (!text || !contents.includes(`\n${anchor.quote.join("\n")}\n`)) outdated.push(id)
    }
    offset = next + 1
  }
  return outdated
}

interface Place {
  readonly repository: PrivateRepository
  /** The disposable index of this comparison. */
  readonly index: string
}

interface TreesRequest {
  /** One repository's sources, at least one. */
  readonly sources: readonly ReviewSource[]
  readonly scope: ReviewScope
  /** The last finished review, or null without one. */
  readonly finished: number | null
  readonly reviewed: readonly TreeVersion[]
  readonly point: ReviewPoint | undefined
  readonly checkouts: Checkouts
}

/** Frames share immutable objects but never an index, even when two clients open concurrently. The caller releases the
 *  answer when it reads it no more. Only then can its objects go. */
export async function reviewTrees(options: FrameOptions, request: TreesRequest, signal: AbortSignal) {
  const { sources } = request
  // SAFETY: reviewTrees receives one nonempty repository group from Map.groupBy.
  const first = sources[0]!
  const key = JSON.stringify([first.ownerSessionId, first.repositoryId, request.scope])
  const remembered: Remembered = options.memory.get(key) ?? { counts: new Map() }
  options.memory.set(key, remembered)
  const home = reviewHome(options.stateDir, first.ownerSessionId, first.repositoryId)
  const repository = await holdPrivateRepository(options.command, home, first.head.length === 64 ? "sha256" : "sha1", signal)
  const { root } = repository
  const index = join(root, `index-${crypto.randomUUID()}`)
  const { own, all, reviewed: reviewedEnv, reviewedPacks } = environmentsOf(home, root, index, first.commonDir)
  const git = new Git(root, options.command, signal, all)
  try {
    const ensureObjects = (files: readonly TreeVersion[]) => restore(git, new Git(root, options.command, signal, reviewedEnv), first.ownerSessionId, files, options.reader)
    const comparison = await compare(git, new Git(root, options.command, signal, own), { repository, index }, options, request, signal, ensureObjects, remembered.learned)
    remembered.learned = comparison.learned
    const finish = async (stop: AbortSignal) => {
      const reader = new Git(root, options.command, stop, all)
      const { point, files, trees, tip } = await comparison.finish(reader)
      // Exclude whole trees, not every object in the alternate store. A staged blob can have a loose duplicate there
      // that Git will prune after the next edit. It can also remove the commits of a branch after a rebase.
      const wanted = [...trees, `^${tip}`].map(id => `${id}\n`).join("")
      for (const filter of PACK_FILTERS) {
        const saved = await reader.run([...SMALL_DELTAS, "pack-objects", "--revs", "--stdout", ...filter], LIST_MAX_BYTES, [0], wanted)
        if (saved.cut) continue
        const bytes = Buffer.from(saved.bytes)
        const review = { files, points: [{ repositoryId: first.repositoryId, ...point }] }
        if (bytes.readUInt32BE(8) === 0) return { ...review, packs: [] }
        // The next process then reads them without a restore.
        if (filter.length) {
          await mkdir(dirname(reviewedPacks), { recursive: true })
          await output(reader, ["pack-objects", "--revs", "--quiet", "--window=0", "--compression=0", reviewedPacks], wanted)
        } else await keepPack(new Git(root, options.command, stop, reviewedEnv), bytes)
        return { ...review, packs: await stageStoredAttachments(options.writer, first.ownerSessionId, [{
          marker: first.repositoryId, mediaType: filter.length ? PARTIAL_PACK : PACK, data: bytes.toString("base64"),
        }]) }
      }
      return undefined
    }
    const outdated = (range: ReviewRange, comments: readonly Pick<ReviewComment, "id" | "anchor">[], files: readonly ChangedFile[]) =>
      outdatedComments(git, range, comments, files)
    return { ...comparison, outdated, root, reads: createGitReads(options.command, all, remembered.counts), finish, release: () => repository.release() }
  } catch (error) {
    // Scratch eviction can have removed a part of the private repository.
    if (error instanceof GitRefused) repository.retire()
    await repository.release()
    throw error
  } finally {
    await Promise.all([index, `${index}.lock`, `${index}.kept`].map(path => rm(path, { force: true })))
  }
}
