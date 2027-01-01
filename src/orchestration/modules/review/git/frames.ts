import type { StoredAttachment } from "../../../../infra/substrate/stored-images.js"
import { parsePatch } from "../../../../protocol/git/diff/patch.js"
import type { ChangedFile } from "../../../../protocol/git/diff/tree-model.js"
import { QUOTE_LINES_MAX, type ReviewAnchor } from "../../../../protocol/modules/review/anchors.js"
import type {
  ReviewAction, ReviewComment, ReviewFile, ReviewFinishRequest, ReviewFolder, ReviewFolderRequest, ReviewFrame,
  ReviewPatch, ReviewPatchRequest, ReviewRepository, ReviewResult, ReviewScope,
} from "../../../../protocol/modules/review/index.js"
import type { ReviewSource } from "../ownership.js"
import { COMMITS_MAX, type GitAnswer } from "./git-reads.js"
import { GitRefused } from "./git-run.js"
import { reviewTrees, type FrameOptions, type TreeVersion } from "./trees.js"

export interface ReviewedFile extends TreeVersion {
  readonly repositoryId: string
}

interface Checkpoint {
  readonly checkpoint: number | null
  readonly comments?: readonly Pick<ReviewComment, "id" | "repositoryId" | "anchor">[]
  readonly reviewed: readonly ReviewedFile[]
}

type Comparison = Awaited<ReturnType<typeof reviewTrees>>
interface Repository extends Comparison {
  readonly folders: Map<string, string>
  readonly files: Map<string, ReviewFile>
}
interface Snapshot {
  readonly sessionId: string
  readonly checkpoint: number | null
  readonly repositories: Map<string, Repository>
}

type Location = Pick<ReviewPatchRequest, "sessionId" | "snapshot" | "repositoryId">
const stale = { ok: false, kind: "stale", error: "This review is no longer available. Refresh and try again." } as const

function refused(error: unknown) {
  const kind = error instanceof GitRefused ? error.refusal.kind : "failed"
  const reason = {
    "not-a-repository": "The repository is no longer available.",
    "revision-gone": "Part of the Git history is no longer available.",
    failed: "Git could not read these changes.",
  }
  return { ok: false, kind, error: reason[kind] } as const
}

function answer<T>(result: GitAnswer<T>): T {
  if (!result.ok) throw new GitRefused(result.refusal)
  return result.value
}

function admit(repositoryId: string, repository: Repository, files: readonly ChangedFile[]) {
  return files.map(file => {
    const version = repository.versions.get(file.path)
    if (!version) throw new Error("Missing file version")
    const id = new Bun.CryptoHasher("sha256").update(JSON.stringify([repositoryId, file.path])).digest("hex")
    const editorDirectory = repository.editors.get(file.path)
    const admitted = { ...file, id, version, base: repository.range.from, ...(editorDirectory ? { editorDirectory } : {}) }
    repository.files.set(id, admitted)
    return admitted
  })
}

/** One process owner. Keep several immutable frames for concurrent readers, never a live repository path from a client.
 * Abort rejects with the signal reason. The state owner compares checkpoints under its mutation lock before Finish. */
export function createReviewFrames(options: FrameOptions) {
  const frames = new Map<string, Snapshot>()
  const patches = new Set<Promise<void>>()

  function find(request: Location) {
    const frame = frames.get(request.snapshot)
    return frame?.sessionId === request.sessionId ? frame.repositories.get(request.repositoryId) : undefined
  }

  async function open(sessionId: string, sources: readonly ReviewSource[], checkpoint: Checkpoint, requested: ReviewScope | undefined, signal: AbortSignal): Promise<ReviewResult<ReviewFrame>> {
    signal.throwIfAborted()
    const scope = requested ?? (checkpoint.checkpoint === null ? "all" : "since")
    const warnings: string[] = []
    const outdated: string[] = []
    const repositories: ReviewRepository[] = []
    const frame: Snapshot = { sessionId, checkpoint: checkpoint.checkpoint, repositories: new Map() }
    const owned = sources.filter(source => source.ownerSessionId === sessionId)
    if (!owned.length) warnings.push("This chat has no confirmed Git history. Changes cannot be attributed to it.")
    const latest = new Map(owned.map(source => [source.id.split(":")[0], source]))
    if ([...latest.values()].filter(source => !source.published).length > COMMITS_MAX) return { ok: false, kind: "unavailable", error: "Too many branches to separate this review." }
    let failure: ReturnType<typeof refused> | undefined
    for (const [id, group] of Map.groupBy(owned, source => source.repositoryId)) {
      // SAFETY: Map.groupBy only produces nonempty groups.
      const { label, commonDir } = group[0]!
      if (group.some(source => source.commonDir !== commonDir)) {
        warnings.push(`${label}: The repository identity changed. Its changes are not included.`)
        continue
      }
      const reviewed = scope === "since" ? checkpoint.reviewed.filter(file => file.repositoryId === id) : []
      try {
        const previous = [...frames.values()].findLast(item => item.sessionId === sessionId)?.repositories.get(id)
        const comparison = await reviewTrees(options, group, reviewed, warnings, signal, previous?.merges)
        const repository: Repository = { ...comparison, files: new Map(), folders: new Map() }
        const changes = answer(await repository.reads.files(repository.root, repository.range, signal))
        const comments = checkpoint.comments?.filter(comment => comment.repositoryId === id) ?? []
        outdated.push(...await comparison.outdated(comments, changes.files))
        const files = admit(id, repository, changes.files)
        const folders = changes.folders.map(item => {
          const folderId = crypto.randomUUID()
          repository.folders.set(folderId, item.path)
          return { ...item, id: folderId }
        })
        repositories.push({ id, label, files, folders, cut: changes.cut })
        frame.repositories.set(id, repository)
      } catch (error) {
        signal.throwIfAborted()
        failure = refused(error)
        warnings.push(`${label}: ${failure.error}`)
      }
    }
    if (failure && !repositories.length) return failure
    signal.throwIfAborted()
    const snapshot = crypto.randomUUID()
    frames.set(snapshot, frame)
    // SAFETY: the cache has more than 32 keys when it evicts the oldest.
    if (frames.size > 32) frames.delete(frames.keys().next().value!)
    return { ok: true, value: { snapshot, scope, checkpoint: checkpoint.checkpoint, repositories, warnings, outdated } }
  }

  async function folder(request: ReviewFolderRequest, signal: AbortSignal): Promise<ReviewResult<ReviewFolder>> {
    const repository = find(request)
    const path = repository?.folders.get(request.folderId)
    if (!repository || !path) return stale
    try {
      const changes = answer(await repository.reads.files(repository.root, repository.range, signal, path))
      return { ok: true, value: { files: admit(request.repositoryId, repository, changes.files), cut: changes.cut } }
    } catch (error) {
      signal.throwIfAborted()
      return refused(error)
    }
  }

  async function patch(request: ReviewPatchRequest, signal: AbortSignal): Promise<ReviewResult<ReviewPatch>> {
    const repository = find(request)
    const file = repository?.files.get(request.fileId)
    if (!repository || !file) return stale
    while (patches.size >= 4) await Promise.race(patches)
    signal.throwIfAborted()
    const slot = Promise.withResolvers<void>()
    patches.add(slot.promise)
    try {
      const result = await repository.reads.patch(repository.root, repository.range, file, signal, request.whole)
      return { ok: true, value: answer(result) }
    } catch (error) {
      signal.throwIfAborted()
      return refused(error)
    } finally {
      patches.delete(slot.promise)
      slot.resolve()
    }
  }

  async function anchor(sessionId: string, action: Extract<ReviewAction, { kind: "add" }>, signal: AbortSignal): Promise<ReviewResult<ReviewAnchor>> {
    const { line, endLine, side } = action
    if (line < 1 || endLine < line || endLine - line >= QUOTE_LINES_MAX) return stale
    const request = { ...action, sessionId, requestId: action.id }
    const file = find(request)?.files.get(action.fileId)
    if (!file) return stale
    for (const whole of [false, true]) {
      const result = await patch({ ...request, whole }, signal)
      if (!result.ok) return result
      const quote: string[] = []
      for (const row of parsePatch(result.value.text).rows) {
        if (row.kind === "line" && row[side] === line + quote.length) quote.push(row.text)
        if (quote.length === endLine - line + 1) return { ok: true, value: { path: file.path, side, line, endLine, quote } }
      }
    }
    return stale
  }

  async function finish(request: ReviewFinishRequest, signal: AbortSignal): Promise<ReviewResult<{ files: readonly ReviewedFile[]; packs: readonly StoredAttachment[] }>> {
    const frame = frames.get(request.snapshot)
    if (!frame || frame.sessionId !== request.sessionId || frame.checkpoint !== request.checkpoint || !request.files.length) return stale
    const reviewed: ReviewedFile[] = []
    for (const { repositoryId, fileId, version } of request.files) {
      const repository = frame.repositories.get(repositoryId)
      const file = repository?.files.get(fileId)
      if (!repository || !file || version !== file.version) return stale
      const { upstream } = repository
      reviewed.push({ repositoryId, path: file.path, version, upstream })
      if (file.status === "renamed" && file.previous) reviewed.push({ repositoryId, path: file.previous, version: "deleted", upstream })
    }
    const packs: StoredAttachment[] = []
    for (const [id, files] of Map.groupBy(reviewed, file => file.repositoryId)) {
      // SAFETY: each selected file was looked up in this same immutable frame above.
      const repository = frame.repositories.get(id)!
      // update-index silently removes a conflicting file or directory. It must
      // not turn that implicit removal into a checkpoint for an unseen version.
      const selected = new Set(files.map(file => file.path))
      for (const path of repository.versions.keys()) {
        for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
          const parent = path.slice(0, i)
          if (repository.versions.has(parent) && selected.has(parent) !== selected.has(path)) {
            const missing = selected.has(parent) ? path : parent
            return { ok: false, kind: "failed", error: `Open ${missing} and review both sides of this file and folder change together.` }
          }
        }
      }
      const saved = await repository.preserve(files, signal)
      if (!saved) return { ok: false, kind: "failed", error: "The reviewed files are too large to save together. Review fewer files at a time." }
      packs.push(...saved)
    }
    return { ok: true, value: { files: reviewed, packs } }
  }

  return { open, folder, patch, anchor, finish }
}
