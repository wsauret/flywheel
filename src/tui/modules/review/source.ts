import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js"
import { treeOf, type TreeNode } from "../../../protocol/git/diff/tree-model.js"
import type { ReviewClient } from "../../../protocol/modules/review/client.js"
import { OTHER_WORK_TITLE, type ReviewFile as ListedFile, type ReviewFrame, type ReviewFolder, type ReviewPatch, type ReviewRepository, type ReviewResult } from "../../../protocol/modules/review/index.js"

export interface ReviewFile extends ListedFile {
  readonly repositoryId: string
  readonly rawPath: string
  readonly patch?: string
  readonly cut?: boolean
  readonly error?: string
  readonly missing?: boolean
  readonly held?: boolean
  /** Other work also changed the file, so it is in no count. */
  readonly other?: boolean
}

type Folder = ReviewRepository["folders"][number] & { readonly repositoryId: string }
export const fileKey = (path: string): string => `file:${path}`

export type FileListRow = {
  readonly key: string
  readonly depth: number
  readonly name: string
  readonly path: string
} & ({ readonly kind: "folder"; readonly lazy?: Folder } | { readonly kind: "file"; readonly file: ReviewFile } | { readonly kind: "heading" })

/** The files in the order of the list, with those that other work also changed in their own group at the end. */
export function inOrder(files: readonly ReviewFile[], folders: readonly Folder[]) {
  const byPath = new Map(files.map(file => [file.path, file]))
  const lazy = new Map(folders.map(folder => [folder.path, folder]))
  const ordered: ReviewFile[] = []
  const tree: FileListRow[] = []
  const visit = (nodes: readonly TreeNode[], depth: number, group = "") => {
    for (const node of nodes) {
      const { name, path } = node
      if (node.kind === "file") {
        // SAFETY: treeOf returns the paths of the same files that keyed byPath.
        const file = byPath.get(path)!
        ordered.push(file)
        tree.push({ kind: "file", key: fileKey(path), name, path, depth, file })
      } else {
        tree.push({ kind: "folder", key: `folder:${group}${path}`, name, path, depth, lazy: lazy.get(path) })
        if (node.kind === "folder") visit(node.children, depth + 1, group)
      }
    }
  }
  const others = files.filter(file => file.other)
  visit(treeOf({ files: files.filter(file => !file.other), folders, cut: false }, undefined), 0)
  if (others.length > 0) {
    tree.push({ kind: "heading", key: "others", name: OTHER_WORK_TITLE, path: "", depth: 0 })
    visit(treeOf({ files: others, folders: [], cut: false }, undefined), 0, "others:")
  }
  return { files: ordered, folders, tree }
}
export type OrderedReview = ReturnType<typeof inOrder>

/** Projection keys never enter a request. Distinguish equal labels as well as equal file names. */
export function displayPath(frame: ReviewFrame | null, repositoryId: string, path: string) {
  const repositories = frame?.repositories ?? []
  const index = repositories.findIndex(repo => repo.id === repositoryId)
  if (index < 0) return `(${repositoryId})/${path}`
  return repositories.length === 1 ? path : `${index + 1}. ${repositories[index]?.label}/${path}`
}

interface DisplayedPatch {
  readonly version: string
  readonly base: string | undefined
  readonly answer: ReviewResult<ReviewPatch>
}

/** Patches belong to a comparison, not a request. Until a new base answers, the previous
 * patch remains readable but cannot supply line numbers to a new comment. */
export function createSource(client: ReviewClient, frame: Accessor<ReviewFrame | null>, say: (words: string) => void) {
  const key = (file: ReviewFile) => JSON.stringify([file.repositoryId, file.id])
  const [patches, setPatches] = createSignal<ReadonlyMap<string, DisplayedPatch>>(new Map())
  const contents = createMemo(() => {
    const current = frame()
    const [expanded, setExpanded] = createSignal<ReadonlyMap<string, ReviewFolder>>(new Map())
    const waiting = new Set<string>()
    const opened = createMemo(() => {
      const folders: Folder[] = []
      const files: ReviewFile[] = []
      const warnings = [...current?.warnings ?? []]
      for (const repo of current?.repositories ?? []) {
        const show = (path: string) => displayPath(current, repo.id, path)
        const add = (file: ListedFile, other = false) => files.push({ ...file, repositoryId: repo.id, rawPath: file.path, path: show(file.path), other })
        for (const file of repo.files) add(file)
        for (const file of repo.others) add(file, true)
        if (repo.cut) warnings.push(`Only part of ${repo.label} is shown.`)
        for (const folder of repo.folders) {
          const path = show(folder.path)
          const loaded = expanded().get(path)
          if (!loaded) folders.push({ ...folder, repositoryId: repo.id, path })
          else {
            for (const file of loaded.files) add(file)
            if (loaded.cut) warnings.push(`Only part of ${path} is shown.`)
          }
        }
      }
      return { ...inOrder(files, folders), warnings, scope: current?.scope, checkpoint: current?.checkpoint }
    })
    const expand = async ({ path, repositoryId, id }: Folder) => {
      if (waiting.has(path)) return
      waiting.add(path)
      const answer = await client.folder(repositoryId, id)
      waiting.delete(path)
      if (current !== frame()) return
      if (answer.ok) setExpanded(previous => new Map(previous).set(path, answer.value))
      else say(answer.error)
    }
    return { opened, expand }
  })
  createEffect(on(frame, (current, prior) => {
    if (current?.scope !== prior?.scope) {
      setPatches(new Map())
      return
    }
    const retained = new Map<string, DisplayedPatch>()
    for (const file of contents().opened().files) {
      const patch = untrack(patches).get(key(file))
      if (patch?.answer.ok) retained.set(key(file), patch)
    }
    setPatches(retained)
  }))
  const patch = (file: ReviewFile) => patches().get(key(file))
  const fresh = (file: ReviewFile) => {
    const shown = patch(file)
    return shown?.version === file.version && shown.base === file.base
  }
  const pending = new Map<ReviewFile, Promise<ReviewResult<ReviewPatch>>>()
  const cancel = (file: ReviewFile) => {
    pending.delete(file)
    client.cancelPatch(file.repositoryId, file.id)
  }
  onCleanup(() => { for (const file of pending.keys()) cancel(file) })
  const follow = (near: Accessor<ReadonlySet<ReviewFile>>) => {
    createEffect(on(near, visible => {
      for (const file of pending.keys()) if (!visible.has(file)) cancel(file)
      const source = contents()
      for (const file of visible) {
        if (pending.has(file) || fresh(file) || file.missing) continue
        const request = client.patch(file.repositoryId, file.id)
        pending.set(file, request)
        void request.then(answer => {
          if (pending.get(file) !== request || source !== contents()) return
          pending.delete(file)
          setPatches(previous => new Map(previous).set(key(file), { version: file.version, base: file.base, answer }))
        })
      }
    }))
  }
  return {
    opened: () => contents().opened(),
    expand: (folder: Folder) => { void contents().expand(folder) },
    follow,
    patch, fresh,
  }
}

/** Why a file starts closed, in the words that its header shows. */
export function closedReason(file: ReviewFile): string | undefined {
  if (file.generated) return "generated"
  return file.additions + file.deletions > 2_000 ? "large" : undefined
}
