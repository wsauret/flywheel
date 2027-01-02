import { rm } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { readStoredContent, stageStoredAttachments, type SessionContentTextReader } from "../../../../infra/substrate/stored-images.js"
import type { AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { SCRATCH_MODULES_DIR, sessionScratchRelativeDir } from "../../../../infra/platform/files/paths.js"
import { ensurePrivateDirectoryUnder } from "../../../../infra/platform/files/private-path.js"
import { stateDirLocation, type ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import type { ChangedFile } from "../../../../protocol/git/diff/tree-model.js"
import type { ReviewComment, ReviewScope } from "../../../../protocol/modules/review/index.js"
import type { ReviewSource } from "../ownership.js"
import { ancestryOf, type Ancestry } from "./ancestry.js"
import { stayed, type CheckoutOptions, type Checkouts, type CheckoutState } from "./checkouts.js"
import type { ReviewPoint, TreeVersion } from "./checkpoint.js"
import { COMMIT_ID, createGitReads, type ReviewRange } from "./git-reads.js"
import { Git, GitRefused, LIST_MAX_BYTES, output } from "./git-run.js"
import { environmentsOf, holdPrivateRepository, type PrivateRepository } from "./private-repository.js"
import { DELETED, rawPath, replay, treeWith, versionsIn, versionsOf, type Step } from "./replay.js"

export interface FrameOptions extends CheckoutOptions {
  readonly reader: SessionContentTextReader
  readonly writer: Pick<AsyncEventWriter, "stageSessionContentNodes">
  readonly stateDir: ProjectStateDir
}

/** Hash exactly the paths of the status check in a disposable private index, without following directories. */
async function freeze(git: Git, writer: Git, source: ReviewSource, state: CheckoutState, place: Place, options: FrameOptions, omit: Set<string>) {
  const { checkout, head } = source
  const paths = new Set<string>()
  const deleted = new Set<string>()
  for (const { path, takes } of state.entries) (takes === "nothing" ? omit : takes === "file" ? paths : deleted).add(path)
  // Git lists an unignored replacement twice, once deleted and once untracked.
  for (const path of paths) deleted.delete(path)
  if (!paths.size && !deleted.size) return head
  await place.repository.readTree(git, place.index, head)
  if (deleted.size) await output(git, ["update-index", "-z", "--index-info"], [...deleted].map(path => `0 ${"0".repeat(head.length)}\t${path}\0`).join(""))
  // Do not consult alternates for this write. A staged blob can otherwise disappear when the project collects garbage.
  if (paths.size) await output(writer, [...await state.git.checkoutRules(), `--work-tree=${checkout}`, "update-index", "--add", "--remove", "-z", "--stdin"], [...paths].join("\0") + "\0")
  await place.repository.count([...paths].map(path => join(checkout, path)))
  if (!await stayed(options, source, state)) throw new Error("The checkout changed while reading files.")
  return (await output(git, ["write-tree"])).trim()
}

/** Resolve every distinct endpoint once. Missing history must not look like a reversal of reviewed work. */
async function endpointTrees(git: Git, ids: readonly string[], previous?: Learned["merges"]) {
  // Scratch eviction also drops synthetic trees. Validate cached results in
  // the same batch as the endpoints before reusing them.
  const cached = previous ? [...previous] : []
  const input = [...ids, ...cached.map(([, { tree }]) => tree)].map(revision => {
    if (!COMMIT_ID.test(revision)) throw new GitRefused({ kind: "revision-gone", revision })
    return `${revision}^{tree}\n`
  }).join("")
  const lines = (await output(git, ["cat-file", "--batch-check=%(objectname)"], input)).split("\n")
  const trees = new Map(ids.map((revision, index) => {
    const tree = lines[index]
    if (!tree || !COMMIT_ID.test(tree)) throw new GitRefused({ kind: "revision-gone", revision })
    return [revision, tree] as const
  }))
  const reusable = new Map(cached.filter(([, { tree }], index) => lines[ids.length + index] === tree))
  return { trees, reusable }
}

/** What the commits of the sources say. Git never changes what a commit id names, so it follows from `ends`. */
interface History {
  readonly ends: readonly string[]
  readonly trees: ReadonlyMap<string, string>
  readonly ancestry: Ancestry
}

/** What one comparison learned that the next one of the same repository can reuse. */
export interface Learned {
  /** The result of each replay, by its inputs. */
  readonly merges: ReadonlyMap<string, { readonly tree: string; readonly omit: ReadonlySet<string> }>
  readonly history: History
  /** The ends with which the review point could not be used. */
  readonly refused: readonly string[] | undefined
}

const endsOf = (sources: readonly ReviewSource[], start: string | undefined) =>
  [...(start === undefined ? [] : [start]), ...sources.flatMap(source => [source.upstream, source.head])]

async function historyOf(git: Git, sources: readonly ReviewSource[], start: string | undefined, previous: Learned | undefined) {
  const ends = endsOf(sources, start)
  const same = previous && isDeepStrictEqual(previous.history.ends, ends) ? previous.history : undefined
  // Merged trees exist only in scratch, so their reuse always needs the check.
  if (same && !previous?.merges.size) return { history: same, reusable: new Map<string, never>() }
  const { trees, reusable } = await endpointTrees(git, [...new Set(ends)], previous?.merges)
  const history: History = { ends, trees, ancestry: same?.ancestry ?? await ancestryOf(git, sources, start) }
  return { history, reusable }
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
}

function segmentsOf(sources: readonly ReviewSource[], { trees, ancestry }: History): Segment[] {
  // SAFETY: a history has the tree of every end, and one segment for each source.
  return sources.map((source, index) => ({ source, base: trees.get(source.upstream)!, head: trees.get(source.head)!, ...ancestry.segments[index]! }))
}

/** Takes the work of the segments that are part of the tip out of it, the newest first. */
const undo = (segments: readonly Segment[]): Step[] =>
  segments.filter(({ related, incorporated }) => related && incorporated).toReversed().map(({ base, head }) => ({ base: head, result: base }))

/** Use the newest incorporated upstream, not the moving branch tip. Undo already incorporated session segments
 * on the left, in reverse order. Apply only outstanding segments on the right.
 *
 * After a finished review, the left side starts at the review point. The segments inside it are then not read. */
async function compare(git: Git, writer: Git, place: Place, options: FrameOptions, request: TreesRequest, ensureObjects: (files: readonly TreeVersion[]) => Promise<void>, previous?: Learned) {
  const { scope, reviewed, point, checkouts, warnings } = request
  let refused: readonly string[] | undefined
  async function sincePoint() {
    if (scope === "all" || !point) return undefined
    const sources = request.sources.filter(source => !point.settled.has(source.id))
    refused = endsOf(sources, point.tip)
    if (isDeepStrictEqual(previous?.refused, refused)) return undefined
    const found = await historyOf(git, sources, point.tip, previous).catch(unlessGone)
    // A rebase can leave the tip of the point behind. The files of all finished reviews then say the same.
    if (!found?.history.ancestry.segments.every(({ related }) => related)) return undefined
    refused = undefined
    return { ...found, sources, point }
  }
  const used = await sincePoint() ?? { ...await historyOf(git, request.sources, undefined, previous), sources: request.sources, point: undefined }
  const { history, reusable } = used
  const segments = segmentsOf(used.sources, history)
  const frozen = new Map<string, string>()
  const merges = new Map<string, { tree: string; omit: ReadonlySet<string> }>()
  async function apply(reader: Git, onto: string, steps: readonly Step[], ...omits: Set<string>[]) {
    const left = steps.filter(step => "versions" in step || step.base !== step.result)
    // Steps that each start at the tree before them need no replay.
    let tree: string | undefined = onto
    for (const step of left) tree = "result" in step && step.base === tree ? step.result : undefined
    if (tree !== undefined) return tree
    const inputs = JSON.stringify([onto, ...left.map(step => [step.base, "versions" in step ? [...step.versions] : step.result])])
    const key = new Bun.CryptoHasher("sha256").update(inputs).digest("hex")
    let merged = merges.get(key) ?? reusable.get(key)
    if (!merged) {
      const conflicts = new Set<string>()
      merged = { tree: await replay(reader, onto, left, conflicts), omit: conflicts }
    }
    merges.set(key, merged)
    for (const omit of omits) for (const path of merged.omit) omit.add(path)
    return merged.tree
  }
  // SAFETY: a history has the tree of its tip, which is one of its ends.
  const tip = history.trees.get(history.ancestry.tip)!
  /** The reviewed state, as steps after the undo of the segments that `from` does not hold. */
  async function finishedSteps(from: ReviewPoint | undefined): Promise<Step[]> {
    if (from) {
      await ensureObjects([{ path: "", version: DELETED, upstream: from.base, ...(from.pack ? { pack: from.pack } : {}) }, { path: "", version: DELETED, upstream: from.reviewed }])
      return [{ base: from.base, result: from.reviewed }]
    }
    await ensureObjects(reviewed)
    return [...Map.groupBy(reviewed, file => file.upstream)].map(([base, files]) =>
      ({ base, versions: new Map(files.map(file => [rawPath(file.path), file.version])) }))
  }
  const omit = new Set<string>()
  const included: Step[] = []
  for (const { source, related, incorporated, base, head } of segments) {
    if (!related) {
      warnings.push(`${source.label}: Changes on a divergent branch are not included.`)
      continue
    }
    let current = head
    const state = checkouts.get(source)
    if (state) {
      const taken = await freeze(git, writer, source, state, place, options, omit)
      current = taken === source.head ? head : taken
      frozen.set(source.checkout, current)
    } else if (checkouts.has(source)) {
      warnings.push(`${source.label}: The checkout changed or is missing. Only confirmed commits are included.`)
    }
    included.push({ base: incorporated ? head : base, result: current })
  }
  const to = await apply(git, tip, included, omit)
  const finishedBefore = scope === "all" ? [] : await finishedSteps(used.point)
  let from = await apply(git, tip, [...undo(segments), ...finishedBefore], omit)
  // Before the conflicting paths are hidden, because Finish also refuses a collision with a hidden one.
  const visible = from
  const earlier = used.point?.omitted ?? []
  const known = omit.size || earlier.length ? await versionsOf(git, visible, to) : undefined
  if (known) {
    // What a finished review could not separate is still missing, unless it changed again since then.
    const missing = new Set([...omit, ...earlier.filter(path => !known.has(path))])
    if (missing.size) warnings.push(`${missing.size} conflicting or nested paths could not be separated and are not included.`)
    const hidden = [...omit].flatMap(path => {
      const version = known.get(path)
      return version ? [[rawPath(path), version] as const] : []
    })
    if (hidden.length) from = await treeWith(git, from, hidden)
  }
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

  /** The point after the person reviewed `files`, which this comparison showed. Finish can come from either scope, so
   *  this starts from the last point and not from what was shown. Every other change stays to review. */
  async function finish(reader: Git, files: readonly Pick<TreeVersion, "path" | "version">[]) {
    const last = used.point ?? (point && segments.every(({ source, related, incorporated }) => related && (incorporated || !point.settled.has(source.id))) ? point : undefined)
    const rest = last ? segments.filter(({ source }) => !last.settled.has(source.id)) : segments
    // Work below a branch that can still move must be taken out after it, so nothing later settles.
    const moving = rest.findIndex(({ source, incorporated }) => incorporated && checkouts.has(source) && source.upstream !== source.head)
    const settled = rest.filter(({ source, related, incorporated }, index) => related && incorporated && !checkouts.has(source) && (moving < 0 || index < moving))
    const settledIds = new Set(settled.map(({ source }) => source.id))
    const base = await apply(reader, tip, undo(rest.filter(({ source }) => !settledIds.has(source.id))))
    const omitted = new Set(last?.omitted)
    await apply(reader, base, undo(settled), omitted)
    const before = await apply(reader, tip, [...undo(rest), ...await finishedSteps(last)], omitted)
    // A path that cannot be separated now counts as it is in `base`, so that a later change of it shows alone.
    const unclear = [...omitted].map(rawPath)
    const now = await versionsIn(reader, before, unclear)
    // A path that neither tree has as a file can be a folder with the files of others.
    const state = new Map([...await versionsIn(reader, base, unclear)].filter(([path, version]) => now.get(path) !== version))
    for (const { path, version } of files) {
      state.set(rawPath(path), version)
      omitted.delete(path)
    }
    return {
      point: { tip: history.ancestry.tip, base, reviewed: await treeWith(reader, before, state), settled: [...settledIds], omitted: [...omitted], extends: last !== undefined },
      tip, ...await withoutSession(reader),
    }
  }

  /** The tip without any work of the session, and the trees that the recorded commits hold. */
  async function withoutSession(reader: Git) {
    const upstream = await apply(reader, tip, undo(segments))
    if (!used.point) return { upstream, committed: [...history.trees.values()] }
    const found = await historyOf(reader, request.sources, undefined, undefined).catch(unlessGone)
    if (found?.history.ancestry.tip !== history.ancestry.tip) return { upstream, committed: [...history.trees.values()] }
    return { upstream: await apply(reader, tip, undo(segmentsOf(request.sources, found.history))), committed: [...history.trees.values(), ...found.history.trees.values()] }
  }
  const learned: Learned = { merges, history, refused }
  return { range: { from, to }, finish, listed, learned }
}

/** Include the synthetic upstream and selected blobs, not the repository's existing objects or other dirty files.
 * A submodule version names a commit in another repository, never an object to pack here. */
function objects(files: readonly TreeVersion[]) {
  const ids = new Set<string>()
  for (const { upstream, version } of files) {
    ids.add(upstream)
    if (version !== DELETED && !version.startsWith("160000 ")) ids.add(version.slice(7))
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
  readonly reviewed: readonly TreeVersion[]
  readonly point: ReviewPoint | undefined
  readonly checkouts: Checkouts
  readonly warnings: string[]
}

/** Frames share immutable objects but never an index, even when two clients open concurrently. The caller releases the
 *  answer when it reads it no more. Only then can its objects go. */
export async function reviewTrees(options: FrameOptions, request: TreesRequest, signal: AbortSignal, previous?: Learned) {
  const { sources } = request
  // SAFETY: reviewTrees receives one nonempty repository group from Map.groupBy.
  const first = sources[0]!
  const home = reviewHome(options.stateDir, first.ownerSessionId, first.repositoryId)
  const repository = await holdPrivateRepository(options.command, home, first.head.length === 64 ? "sha256" : "sha1", signal)
  const { root } = repository
  const index = join(root, `index-${crypto.randomUUID()}`)
  const { own, all, reviewed: reviewedEnv } = environmentsOf(home, root, index, first.commonDir)
  const git = new Git(root, options.command, signal, all)
  try {
    const ensureObjects = (files: readonly TreeVersion[]) => restore(git, new Git(root, options.command, signal, reviewedEnv), first.ownerSessionId, files, options.reader)
    const comparison = await compare(git, new Git(root, options.command, signal, own), { repository, index }, options, request, ensureObjects, previous)
    const finish = async (files: readonly Pick<TreeVersion, "path" | "version">[], stop: AbortSignal) => {
      const reader = new Git(root, options.command, stop, all)
      const { point, upstream, tip, committed } = await comparison.finish(reader, files)
      const reviewedFiles = files.map(file => ({ ...file, upstream }))
      // Exclude whole trees, not every object in the alternate store. A staged blob can have a loose duplicate there
      // that Git will prune after the next edit.
      const pack = (trees: readonly string[], present: readonly string[]) => reader.run(["pack-objects", "--revs", "--stdout"], LIST_MAX_BYTES, [0],
        objects([...reviewedFiles, ...trees.map(tree => ({ path: "", version: DELETED, upstream: tree }))]) + present.map(id => `^${id}\n`).join(""))
      const state = [point.base, point.reviewed]
      // Git can remove the commits of a branch after a rebase, so the pack holds their files while it is not too large.
      let saved = await pack(state, [tip])
      if (saved.cut) saved = await pack(state, committed)
      // Without the point, the next comparison reads the files of all finished reviews.
      const whole = !saved.cut
      if (!whole) saved = await pack([], committed)
      if (saved.cut) return undefined
      const bytes = Buffer.from(saved.bytes)
      const answer = { files: reviewedFiles, points: whole ? [{ repositoryId: first.repositoryId, ...point }] : [] }
      if (bytes.readUInt32BE(8) === 0) return { ...answer, packs: [] }
      // The next process then reads them without a restore.
      await keepPack(new Git(root, options.command, stop, reviewedEnv), bytes)
      return { ...answer, packs: await stageStoredAttachments(options.writer, first.ownerSessionId, [{
        marker: first.repositoryId, mediaType: "application/x-git-packed-objects", data: bytes.toString("base64"),
      }]) }
    }
    const outdated = (comments: readonly Pick<ReviewComment, "id" | "anchor">[], files: readonly ChangedFile[]) =>
      outdatedComments(git, comparison.range, comments, files)
    return { ...comparison, outdated, root, reads: createGitReads(options.command, all), finish, release: () => repository.release() }
  } catch (error) {
    // Scratch eviction can have removed a part of the private repository.
    if (error instanceof GitRefused) repository.retire()
    await repository.release()
    throw error
  } finally {
    await Promise.all([index, `${index}.lock`, `${index}.kept`].map(path => rm(path, { force: true })))
  }
}
