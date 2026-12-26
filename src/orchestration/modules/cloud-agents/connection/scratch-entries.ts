import type { Stats } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import { join } from "node:path"
import { isRuntimeScratchEntry } from "../../../../infra/platform/files/paths.js"

export interface ScratchFile { readonly path: string; readonly info: Stats }

/** What is at the top of a scratch folder: a file, or a folder with everything in it. It crosses between the two computers
 *  whole or not at all. */
export interface ScratchEntry {
  readonly path: string
  readonly files: readonly ScratchFile[]
  readonly bytes: number
  /** It holds a Git repository, whose metadata never crosses (ARCH-BOUNDARIES-018). */
  readonly isRepository: boolean
}

/** The entries of a scratch folder that an agent made, with those of their files that count, the smallest first. So one
 *  large clone or build does not keep the notes beside it from crossing. */
export async function scratchEntries(folder: string, counts: (file: ScratchFile) => boolean = () => true): Promise<readonly ScratchEntry[]> {
  const names = (await namesIn(folder)).filter((name) => {
    const lower = name.toLowerCase()
    return !isRuntimeScratchEntry(lower) && lower !== ".git"
  })
  const entries = await Promise.all(names.map(async (name): Promise<ScratchEntry> => {
    const { files, isRepository } = await filesBelow(join(folder, name))
    const counted = files.filter(counts)
    return { path: join(folder, name), files: counted, isRepository, bytes: counted.reduce((sum, { info }) => sum + info.size, 0) }
  }))
  return entries.filter(({ files }) => files.length > 0).toSorted((left, right) => left.bytes - right.bytes)
}

const namesIn = (folder: string): Promise<string[]> => readdir(folder).catch(() => [])

/** The regular files at or below a path. A link is no file, because it can lead anywhere. */
async function filesBelow(path: string): Promise<{ readonly files: readonly ScratchFile[]; readonly isRepository: boolean }> {
  const info = await lstat(path).catch(() => undefined)
  if (info?.isFile()) return { files: [{ path, info }], isRepository: false }
  if (!info?.isDirectory()) return { files: [], isRepository: false }
  const names = await namesIn(path)
  const contents = names.filter(name => name.toLowerCase() !== ".git")
  const parts = await Promise.all(contents.map(name => filesBelow(join(path, name))))
  return { files: parts.flatMap(({ files }) => files), isRepository: contents.length < names.length || parts.some(({ isRepository }) => isRepository) }
}