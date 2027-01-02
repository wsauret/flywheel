import { parsePatch } from "../../../../protocol/git/diff/patch.js"
import type { ChangedFile } from "../../../../protocol/git/diff/tree-model.js"
import { QUOTE_LINES_MAX, type ReviewAnchor } from "../../../../protocol/modules/review/anchors.js"
import type {
  ReviewAction, ReviewComment, ReviewFile, ReviewFinishRequest, ReviewFolder, ReviewFolderRequest, ReviewFrame,
  ReviewPatch, ReviewPatchRequest, ReviewRepository, ReviewResult, ReviewScope,
} from "../../../../protocol/modules/review/index.js"
import type { ReviewSource } from "../facts.js"
import type { Checkpoint, FinishedReview } from "./checkpoint.js"
import { compareRepositories, defaultScope, refused, type Comparison } from "./comparisons.js"
import { answer, type ReviewRange } from "./git-reads.js"
import type { FrameOptions } from "./trees.js"

interface FrameCheckpoint extends Checkpoint {
  readonly comments?: readonly Pick<ReviewComment, "id" | "repositoryId" | "anchor">[]
}

interface Repository extends Comparison, Awaited<ReturnType<Comparison["listed"]>> {
  readonly folders: Map<string, string>
  readonly files: Map<string, { readonly file: ReviewFile; readonly range: ReviewRange }>
}
interface Snapshot {
  readonly sessionId: string
  readonly checkpoint: number | null
  readonly repositories: Map<string, Repository>
}

/** Lets the objects of the frame go. */
const releaseAll = ({ repositories }: Pick<Snapshot, "repositories">) => Promise.all([...repositories.values()].map(repository => repository.release()))

type Location = Pick<ReviewPatchRequest, "sessionId" | "snapshot" | "repositoryId">
/** How many frames stay readable, over all sessions. */
const FRAMES_MAX = 32
const stale = { ok: false, kind: "stale", error: "This review is no longer available. Refresh and try again." } as const

function admit(repositoryId: string, repository: Repository, files: readonly ChangedFile[], { range, versions }: Pick<Repository, "range" | "versions"> = repository) {
  return files.map(file => {
    const version = versions.get(file.path)
    if (!version) throw new Error("Missing file version")
    const id = new Bun.CryptoHasher("sha256").update(JSON.stringify([repositoryId, file.path])).digest("hex")
    const editorDirectory = range === repository.range ? repository.editors.get(file.path) : undefined
    const admitted = { ...file, id, version, base: range.from, ...(editorDirectory ? { editorDirectory } : {}) }
    repository.files.set(id, { file: admitted, range })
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

  async function open(sessionId: string, sources: readonly ReviewSource[], checkpoint: FrameCheckpoint, requested: ReviewScope | undefined, signal: AbortSignal): Promise<ReviewResult<ReviewFrame>> {
    signal.throwIfAborted()
    const scope = requested ?? defaultScope(checkpoint)
    const warnings: string[] = []
    const outdated: string[] = []
    const frame: Snapshot = { sessionId, checkpoint: checkpoint.checkpoint, repositories: new Map() }
    const result = await compareRepositories(options, {
      sessionId, sources, checkpoint, scope, signal, warnings,
    }, async ({ id, label, compare }): Promise<ReviewRepository> => {
      const comparison = await compare()
      try {
        const repository: Repository = { ...comparison, ...await comparison.listed(), files: new Map(), folders: new Map() }
        const changes = answer(await repository.reads.files(repository.root, repository.range, signal))
        const comments = checkpoint.comments?.filter(comment => comment.repositoryId === id) ?? []
        const inseparable = await comparison.inseparableFiles(repository.reads, repository.versions)
        const apart = new Set(inseparable?.files.map(({ path }) => path))
        outdated.push(...await comparison.outdated(repository.range, comments.filter(comment => !apart.has(comment.anchor.path)), changes.files))
        const files = admit(id, repository, changes.files)
        let others: ReviewFile[] = []
        if (inseparable) {
          outdated.push(...await comparison.outdated(inseparable.range, comments.filter(comment => apart.has(comment.anchor.path)), inseparable.files))
          others = admit(id, repository, inseparable.files, inseparable)
        }
        const folders = changes.folders.map(item => {
          const folderId = crypto.randomUUID()
          repository.folders.set(folderId, item.path)
          return { ...item, id: folderId }
        })
        frame.repositories.set(id, repository)
        return { id, label, files, others, folders, cut: changes.cut }
      } catch (error) {
        await comparison.release()
        throw error
      }
    }).catch(async (error: unknown) => {
      await releaseAll(frame)
      throw error
    })
    if (!result.ok) return result
    if (signal.aborted) await releaseAll(frame)
    signal.throwIfAborted()
    const snapshot = crypto.randomUUID()
    frames.set(snapshot, frame)
    for (const [oldest, { repositories }] of frames) {
      if (frames.size <= FRAMES_MAX) break
      frames.delete(oldest)
      await releaseAll({ repositories })
    }
    return { ok: true, value: { snapshot, scope, checkpoint: checkpoint.checkpoint, repositories: result.value, warnings, outdated } }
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
    const found = repository?.files.get(request.fileId)
    if (!repository || !found) return stale
    while (patches.size >= 4) await Promise.race(patches)
    signal.throwIfAborted()
    const slot = Promise.withResolvers<void>()
    patches.add(slot.promise)
    try {
      const result = await repository.reads.patch(repository.root, found.range, found.file, signal, request.whole)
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
    const file = find(request)?.files.get(action.fileId)?.file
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

  /** Marks all that the snapshot holds, also what no client opened or listed. */
  async function finish(request: ReviewFinishRequest, signal: AbortSignal): Promise<ReviewResult<Required<FinishedReview>>> {
    const frame = frames.get(request.snapshot)
    if (!frame || frame.sessionId !== request.sessionId || frame.checkpoint !== request.checkpoint) return stale
    const finished: Required<FinishedReview>[] = []
    for (const [repositoryId, repository] of frame.repositories) {
      const saved = await repository.finish(signal)
      if (!saved) return { ok: false, kind: "failed", error: "This review changes too many files to save." }
      finished.push({ ...saved, files: saved.files.map(file => ({ ...file, repositoryId })) })
    }
    return { ok: true, value: { files: finished.flatMap(({ files }) => files), packs: finished.flatMap(({ packs }) => packs), points: finished.flatMap(({ points }) => points) } }
  }

  /** No frame can be read after this. */
  async function dispose() {
    const held = [...frames.values()]
    frames.clear()
    await Promise.all(held.map(releaseAll))
  }

  return { open, folder, patch, anchor, finish, dispose }
}
