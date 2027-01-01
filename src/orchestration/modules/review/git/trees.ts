import { rm } from "node:fs/promises"
import { join } from "node:path"
import { createKeyedLanes } from "../../../../infra/async/ordered-lane.js"
import { readStoredContent, stageStoredAttachments, type SessionContentTextReader, type StoredAttachment } from "../../../../infra/substrate/stored-images.js"
import type { AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { SCRATCH_MODULES_DIR, sessionScratchRelativeDir } from "../../../../infra/platform/files/paths.js"
import { ensurePrivateDirectoryUnder } from "../../../../infra/platform/files/private-path.js"
import { stateDirLocation, type ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import type { ChangedFile } from "../../../../protocol/git/diff/tree-model.js"
import type { ReviewComment } from "../../../../protocol/modules/review/index.js"
import type { ReviewSource } from "../ownership.js"
import { COMMIT_ID, createGitReads, LIST_MAX_BYTES, type ReviewRange } from "./git-reads.js"
import { Git, GitRefused } from "./git-run.js"

export interface TreeVersion {
  readonly path: string
  readonly version: string
  readonly upstream: string
  readonly pack?: StoredAttachment
}

export interface FrameOptions {
  readonly reader: SessionContentTextReader
  readonly writer: Pick<AsyncEventWriter, "stageSessionContentNodes">
  readonly command: OwnedCommandRunner
  readonly stateDir: ProjectStateDir
  readonly sameGeneration: (source: ReviewSource) => Promise<boolean>
}

const DELETED = "deleted"
// Even reinitializing an existing bare repository takes Git's exclusive config lock.
const initialize = createKeyedLanes()

/** Never assemble a tree or a checkpoint from a partial plumbing answer. */
async function output(git: Git, args: string[], stdin?: string): Promise<string> {
  const result = await git.run(args, LIST_MAX_BYTES, [0], stdin)
  if (result.cut || result.stdout.includes("�")) throw new Error("Cannot read all Git paths.")
  return result.stdout
}

async function writeTree(git: Git) {
  return (await output(git, ["write-tree"])).trim()
}

/** Only status reads the real index. Hash exactly its paths in a disposable private index, without following directories. */
async function freeze(git: Git, writer: Git, source: ReviewSource, options: FrameOptions, warnings: string[], omit: Set<string>, signal: AbortSignal) {
  const { checkout, branch, head } = source
  const live = new Git(checkout, options.command, signal)
  const unchanged = async () => await options.sameGeneration(source)
    && (await output(live, ["symbolic-ref", "HEAD"])).trim() === `refs/heads/${branch}`
    && (await output(live, ["rev-parse", "HEAD"])).trim() === head
  if (!await unchanged()) {
    warnings.push(`${source.label}: The checkout changed or is missing. Only confirmed commits are included.`)
    return undefined
  }
  const merging = (await live.run(["rev-parse", "--verify", "-q", "MERGE_HEAD"], 1024, [0, 1])).exitCode === 0
  const status = await output(live, ["status", "--porcelain", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty", "-z"])
  const paths = new Set<string>()
  const deleted = new Set<string>()
  for (const entry of status.split("\0")) {
    if (!entry) continue
    const path = entry.slice(3)
    // The index of an unfinished merge contains incoming work even without conflicts.
    if (/^(?:.U|U.|DD|AA)/.test(entry) || path.endsWith("/") || (merging && !entry.startsWith("??"))) omit.add(path)
    else if (entry.startsWith("D")) deleted.add(path)
    else paths.add(path)
  }
  // Git lists an unignored replacement twice, once deleted and once untracked.
  for (const path of paths) deleted.delete(path)
  if (!paths.size && !deleted.size) return head
  await output(git, ["read-tree", head])
  if (deleted.size) await output(git, ["update-index", "-z", "--index-info"], [...deleted].map(path => `0 ${"0".repeat(head.length)}\t${path}\0`).join(""))
  // Do not consult alternates for this write. A staged blob can otherwise disappear when the project collects garbage.
  if (paths.size) await output(writer, [...await live.checkoutRules(), `--work-tree=${checkout}`, "update-index", "--add", "--remove", "-z", "--stdin"], [...paths].join("\0") + "\0")
  if (!await unchanged()) throw new Error("The checkout changed while reading files.")
  return writeTree(git)
}

/** Apply exact path versions to a tree. Remove old paths first, including the source of a rename. */
async function overlay(git: Git, tree: string, files: readonly Pick<TreeVersion, "path" | "version">[]) {
  const remove: string[] = []
  const add: string[] = []
  for (const { path, version } of files) {
    if (version === DELETED) remove.push(`0 ${"0".repeat(tree.length)}\t${path}\0`)
    else add.push(`${version}\t${path}\0`)
  }
  await output(git, ["read-tree", tree])
  await output(git, ["update-index", "-z", "--index-info"], remove.join("") + add.join(""))
  return writeTree(git)
}

async function versionsOf(git: Git, from: string, to: string) {
  const raw = await output(git, ["diff", "--raw", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-abbrev", "-z", from, to, "--"])
  const parts = raw.split("\0")
  const versions = new Map<string, string>()
  for (let i = 0; i < parts.length - 1; i += 2) {
    const [, mode, , id] = parts[i]?.split(" ") ?? []
    const path = parts[i + 1]
    if (!path || !mode || !id) throw new Error("Incomplete Git result")
    versions.set(path, mode === "000000" ? DELETED : `${mode} ${id}`)
  }
  return versions
}

/** Give Git a single explicit merge base, including on versions without merge-tree --merge-base.
 * The synthetic commits have no refs and exist only in the private object store. */
async function applySegment(git: Git, onto: string, base: string, result: string, omit: Set<string>) {
  const commit = async (tree: string, parent?: string) => (await output(git, ["commit-tree", tree, "-m", "Review", ...(parent ? ["-p", parent] : [])])).trim()
  const parent = await commit(base)
  const [left, right] = await Promise.all([commit(onto, parent), commit(result, parent)])
  const answer = await git.run(["-c", "merge.renames=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", left, right], LIST_MAX_BYTES, [0, 1])
  const [tree, ...conflicts] = answer.stdout.split("\0")
  if (answer.cut || !tree || !COMMIT_ID.test(tree) || (answer.exitCode && !conflicts[0])) throw new Error("Cannot separate these changes.")
  for (const path of conflicts) if (path) omit.add(path)
  return tree
}

/** Resolve every distinct endpoint once. Missing history must not look like a reversal of reviewed work. */
async function endpointTrees(git: Git, sources: readonly ReviewSource[], previous?: ReadonlyMap<string, string>) {
  const ids = [...new Set(sources.flatMap(source => [source.upstream, source.head]))]
  // Scratch eviction also drops synthetic trees. Validate cached results in
  // the same batch as the endpoints before reusing them.
  const cached = previous ? [...previous] : []
  const input = [...ids, ...cached.map(([, tree]) => tree)].map(revision => {
    if (!COMMIT_ID.test(revision)) throw new GitRefused({ kind: "revision-gone", revision })
    return `${revision}^{tree}\n`
  }).join("")
  const lines = (await output(git, ["cat-file", "--batch-check=%(objectname)"], input)).split("\n")
  const trees = new Map(ids.map((revision, index) => {
    const tree = lines[index]
    if (!tree || !COMMIT_ID.test(tree)) throw new GitRefused({ kind: "revision-gone", revision })
    return [revision, tree] as const
  }))
  const reusable = new Map(cached.filter(([, id], index) => lines[ids.length + index] === id))
  return { trees, reusable }
}

/** Walk only the graph between the session endpoints. If a checkout was made from
 * an older branch, the first upstream need not be the oldest. In that case ask
 * Git about relationships that cross the lower boundary. */
async function ancestry(git: Git, first: string, ids: readonly string[]) {
  if (ids.length === 1) return (a: string, b: string) => a === b
  const before = (await output(git, ["rev-parse", `${first}^@`])).trim().split("\n").filter(Boolean)
  const revisions = [...ids, ...before.map(id => `^${id}`)]
  const rows = await output(git, ["rev-list", "--parents", "--stdin"], revisions.join("\n") + "\n")
  const graph = new Map<string, string[]>()
  for (const row of rows.trim().split("\n")) {
    const [id, ...parents] = row.split(" ")
    if (id) graph.set(id, parents)
  }
  return async (a: string, b: string) => {
    if (a === b) return true
    if (!graph.has(a)) return (await git.run(["merge-base", "--is-ancestor", a, b], 1024, [0, 1])).exitCode === 0
    const pending = new Set([b])
    for (const id of pending) {
      for (const parent of graph.get(id) ?? []) {
        if (parent === a) return true
        pending.add(parent)
      }
    }
    return false
  }
}

/** Use the newest incorporated upstream, not the moving branch tip. Undo already incorporated session segments
 * on the left, in reverse order. Apply only outstanding segments on the right. */
async function compare(git: Git, writer: Git, sources: readonly ReviewSource[], reviewed: readonly TreeVersion[], options: FrameOptions, warnings: string[], signal: AbortSignal, previous?: ReadonlyMap<string, string>) {
  const omit = new Set<string>()
  const { trees, reusable } = await endpointTrees(git, sources, previous)
  // SAFETY: each repository is a nonempty group from Map.groupBy.
  let tip = sources[0]!.upstream
  const ancestor = await ancestry(git, tip, [...trees.keys()])
  const checkouts = new Map<string, string>()
  const merges = new Map<string, string>()
  async function apply(onto: string, base: string, result: string) {
    if (base === result || onto === result) return onto
    if (onto === base) return result
    const key = [onto, base, result].join(":")
    const conflicts = new Set<string>()
    const merged = reusable.get(key) ?? await applySegment(git, onto, base, result, conflicts)
    for (const path of conflicts) omit.add(path)
    if (!conflicts.size) merges.set(key, merged)
    return merged
  }
  const latest = new Map(sources.map(source => [source.id.split(":")[0], source]))
  for (const source of sources) {
    if (await ancestor(tip, source.upstream)) tip = source.upstream
  }
  // SAFETY: endpointTrees checks every source endpoint before returning.
  const tree = (id: string) => trees.get(id)!
  let upstream = tree(tip)
  let to = upstream
  const included: { base: string; head: string }[] = []
  for (const source of sources) {
    if (!await ancestor(source.upstream, tip) || !await ancestor(source.upstream, source.head)) {
      warnings.push(`${source.label}: Changes on a divergent branch are not included.`)
      continue
    }
    const head = tree(source.head)
    const base = tree(source.upstream)
    const incorporated = await ancestor(source.head, tip)
    if (incorporated && head !== base) included.push({ base, head })
    let current = head
    if (!source.published && latest.get(source.id.split(":")[0]) === source) {
      const frozen = await freeze(git, writer, source, options, warnings, omit, signal)
      if (frozen) {
        current = frozen === source.head ? head : frozen
        checkouts.set(source.checkout, current)
      }
    }
    to = await apply(to, incorporated ? head : base, current)
  }
  for (const { head, base } of included.toReversed()) upstream = await apply(upstream, head, base)
  let from = upstream
  for (const [prior, files] of Map.groupBy(reviewed, file => file.upstream)) {
    from = await apply(from, prior, await overlay(git, prior, files))
  }
  const versions = await versionsOf(git, from, to)
  if (omit.size) {
    warnings.push(`${omit.size} conflicting or nested paths could not be separated and are not included.`)
    const hidden = [...omit].flatMap(path => {
      const version = versions.get(path)
      return version ? [{ path, version }] : []
    })
    if (hidden.length) from = await overlay(git, from, hidden)
  }
  const editors = new Map<string, string>()
  for (const [directory, checkout] of checkouts) {
    const different = checkout === to ? undefined : await versionsOf(git, checkout, to)
    for (const [path, version] of versions) {
      if (!different?.has(path) && version.startsWith("100")) editors.set(path, directory)
    }
  }
  return { range: { from, to }, upstream, versions, editors, merges }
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

async function restore(git: Git, sessionId: string, files: readonly TreeVersion[], reader: SessionContentTextReader) {
  const packs = new Map(files.flatMap(file => file.pack ? [[file.pack.content.root, file.pack] as const] : []))
  if (!packs.size) return
  const status = await output(git, ["cat-file", "--batch-check"], objects(files))
  if (!status.includes(" missing\n")) return
  for (const pack of packs.values()) {
    const data = await readStoredContent(reader, sessionId, pack.content)
    await git.run(["index-pack", "--stdin"], 1024, [0], Buffer.from(data, "base64"))
  }
}

function reviewRoot(stateDir: ProjectStateDir, sessionId: string, repositoryId: string): string {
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

/** Frames share immutable objects but never an index, even when two clients open concurrently. */
export async function reviewTrees(options: FrameOptions, sources: readonly ReviewSource[], reviewed: readonly TreeVersion[], warnings: string[], signal: AbortSignal, previous?: ReadonlyMap<string, string>) {
  // SAFETY: reviewTrees receives one nonempty repository group from Map.groupBy.
  const first = sources[0]!
  const root = reviewRoot(options.stateDir, first.ownerSessionId, first.repositoryId)
  const index = join(root, `index-${crypto.randomUUID()}`)
  const privateEnv = {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "no-config"), GIT_DIR: root, GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: "Review", GIT_AUTHOR_EMAIL: "review@localhost", GIT_AUTHOR_DATE: "@1000000000 +0000",
    GIT_COMMITTER_NAME: "Review", GIT_COMMITTER_EMAIL: "review@localhost", GIT_COMMITTER_DATE: "@1000000000 +0000",
  }
  const writer = new Git(root, options.command, signal, privateEnv)
  const env = { ...privateEnv, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(first.commonDir, "objects")) }
  const git = new Git(root, options.command, signal, env)
  try {
    await initialize.run(root, () => output(writer, ["init", "-q", "--bare", "--template=", `--object-format=${first.head.length === 64 ? "sha256" : "sha1"}`]))
    await restore(git, first.ownerSessionId, reviewed, options.reader)
    const comparison = await compare(git, writer, sources, reviewed, options, warnings, signal, previous)
    const preserve = async (files: readonly TreeVersion[], stop: AbortSignal) => {
      const source = new Git(root, options.command, stop, env)
      // Exclude committed trees, not every object in the alternate store. A staged blob
      // can have a loose duplicate there that Git will prune after the next edit.
      const committed = new Set(sources.flatMap(item => [item.head, item.upstream]))
      const exclude = [...committed].map(id => `^${id}^{tree}\n`).join("")
      const pack = await source.run(["pack-objects", "--revs", "--stdout"], LIST_MAX_BYTES, [0], objects(files) + exclude)
      if (pack.cut) return undefined
      const bytes = Buffer.from(pack.bytes)
      if (bytes.readUInt32BE(8) === 0) return []
      return stageStoredAttachments(options.writer, first.ownerSessionId, [{
        marker: first.repositoryId, mediaType: "application/x-git-packed-objects", data: bytes.toString("base64"),
      }])
    }
    const outdated = (comments: readonly Pick<ReviewComment, "id" | "anchor">[], files: readonly ChangedFile[]) =>
      outdatedComments(git, comparison.range, comments, files)
    return { ...comparison, outdated, root, reads: createGitReads(options.command, env), preserve }
  } finally {
    await Promise.all([index, `${index}.lock`].map(path => rm(path, { force: true })))
  }
}
