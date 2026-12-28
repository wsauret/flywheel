import { Schema } from "effect"
import { randomUUID } from "node:crypto"
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs"
import { join, sep } from "node:path"

/** What setup sends to a machine: a private folder on this computer that
 *  holds one snapshot of everything, which does not change once it is sealed
 *  (PI-REMOTE-049). Each unit is a file or a folder that appears at its place
 *  on the machine whole or not at all. It is staged at `tree/<index>`. */

const Unit = Schema.Struct({
  /** Where it goes on the machine, absolute. */
  to: Schema.NonEmptyString,
  /** What the progress line calls it. */
  section: Schema.NonEmptyString,
  /** The unit holds this project, which the machine then lists. */
  project: Schema.optionalKey(Schema.Struct({ root: Schema.NonEmptyString, label: Schema.NonEmptyString })),
  /** The unit holds, at `path` below it, the data folder of the project at
   *  `project`, which another unit brings. The machine puts what is in that
   *  folder into the project's entry, and `to` only names it for the person. */
  data: Schema.optionalKey(Schema.Struct({ project: Schema.NonEmptyString, path: Schema.NonEmptyString })),
})
export type TransferUnit = typeof Unit.Type

/** One entry of a unit, or one slice of a large file. `path` starts with the
 *  index of its unit. */
const Piece = Schema.Union([
  Schema.Struct({ path: Schema.NonEmptyString, directory: Schema.Literal(true), mode: Schema.Int }),
  Schema.Struct({ path: Schema.NonEmptyString, link: Schema.String }),
  Schema.Struct({ path: Schema.NonEmptyString, mode: Schema.Int, mtimeMs: Schema.Number, size: Schema.Int, offset: Schema.Int, length: Schema.Int }),
])
type TransferPiece = typeof Piece.Type
export const TransferPieces = Schema.fromJsonString(Schema.Array(Piece))

const Part = Schema.Struct({ section: Schema.NonEmptyString, bytes: Schema.Int, pieces: Schema.Array(Piece) })
/** The private files that the person was shown for this export, by their path
 *  on the computer that made it, and whether it holds them. `late` names
 *  those that appeared after that, which it never holds. */
const PrivateFiles = Schema.Struct({ sent: Schema.Boolean, paths: Schema.Array(Schema.String), late: Schema.Array(Schema.String) })
const Sealed = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.NonEmptyString,
  createdAt: Schema.Number,
  privateFiles: PrivateFiles,
  units: Schema.Array(Unit),
  parts: Schema.Array(Part),
})
export type SealedExport = typeof Sealed.Type & { readonly directory: string }

const MANIFEST = "export.json"
/** The content of one part, before compression. A stopped upload repeats at
 *  most the parts on their way, and a part is all that memory holds. */
const PART_BYTES = 8 * 1024 * 1024
const PART_PIECES = 2_000
/** How long an unfinished export waits here, and its parts on the machine,
 *  for the run that continues it. */
const EXPORT_LIFETIME_MS = 3 * 24 * 60 * 60_000

/** The staged place of unit `index` below the export at `directory`. */
export const stagedUnit = (directory: string, index: number): string => join(directory, "tree", String(index))

/** Starts an empty export at `directory`, in place of one that no run can
 *  continue. */
export function startExport(directory: string): void {
  removeExport(directory)
  mkdirSync(join(directory, "tree"), { recursive: true, mode: 0o700 })
}

/** Fixes what the export sends. Units go in order. `omits` names entries of a
 *  unit that stay here. The manifest lands last, so an export with one is
 *  complete. */
export function sealExport(directory: string, units: readonly TransferUnit[], options: { readonly privateFiles?: typeof PrivateFiles.Type; readonly omits?: (unit: number, path: string) => boolean; readonly sectionOf?: (unit: number, path: string) => string | undefined; readonly partBytes?: number } = {}): SealedExport {
  const partBytes = options.partBytes ?? PART_BYTES
  // One open part for each section, so that a section's parts stay together.
  const sections = new Map<string, { section: string; bytes: number; pieces: TransferPiece[] }[]>()
  const add = (section: string, piece: TransferPiece, bytes: number): void => {
    const parts = sections.get(section) ?? []
    sections.set(section, parts)
    let part = parts.at(-1)
    if (part === undefined || part.bytes + bytes > partBytes || part.pieces.length >= PART_PIECES) {
      part = { section, bytes: 0, pieces: [] }
      parts.push(part)
    }
    part.pieces.push(piece)
    part.bytes += bytes
  }
  const visit = (unit: number, relative: string, section: string): void => {
    const file = join(stagedUnit(directory, unit), relative)
    const path = relative === "" ? String(unit) : `${unit}/${relative}`
    const stat = lstatSync(file)
    const own = options.sectionOf?.(unit, relative) ?? section
    if (stat.isSymbolicLink()) add(own, { path, link: readlinkSync(file).split(sep).join("/") }, 0)
    else if (stat.isDirectory()) {
      add(own, { path, directory: true, mode: machineMode(file, stat) }, 0)
      for (const name of readdirSync(file).sort()) {
        const child = relative === "" ? name : `${relative}/${name}`
        if (!options.omits?.(unit, child)) visit(unit, child, own)
      }
    } else if (stat.isFile()) {
      const mode = machineMode(file, stat)
      let offset = 0
      do {
        const length = Math.min(partBytes, stat.size - offset)
        add(own, { path, mode, mtimeMs: stat.mtimeMs, size: stat.size, offset, length }, length)
        offset += length
      } while (offset < stat.size)
    }
  }
  for (const [index, { section }] of units.entries()) visit(index, "", section)
  const sealed: typeof Sealed.Type = { version: 1, id: randomUUID(), createdAt: Date.now(), privateFiles: options.privateFiles ?? { sent: false, paths: [], late: [] }, units, parts: [...sections.values()].flat() }
  const pending = join(directory, `${MANIFEST}.tmp`)
  writeFileSync(pending, JSON.stringify(sealed), { mode: 0o600 })
  renameSync(pending, join(directory, MANIFEST))
  return { ...sealed, directory }
}

/** The mode that the staged entry at `file` gets on the machine. Windows keeps
 *  no POSIX modes and reports every entry as open to all accounts. So from
 *  there each entry is private to its owner, and a file that starts with `#!`
 *  can run. */
function machineMode(file: string, stat: Stats): number {
  if (process.platform !== "win32") return stat.mode & 0o777
  return stat.isDirectory() || startsAsScript(file) ? 0o700 : 0o600
}

function startsAsScript(file: string): boolean {
  const start = Buffer.alloc(2)
  const opened = openSync(file, "r")
  try {
    readSync(opened, start, 0, start.length, 0)
  } finally {
    closeSync(opened)
  }
  return start.toString("latin1") === "#!"
}

/** The sealed export at `directory`, or nothing when there is none that a
 *  run can continue, also when a staged file is gone or has another size. */
export function readExport(directory: string): SealedExport | undefined {
  try {
    const sealed = Schema.decodeUnknownSync(Schema.fromJsonString(Sealed))(readFileSync(join(directory, MANIFEST), "utf8"))
    return Date.now() - sealed.createdAt > EXPORT_LIFETIME_MS || !holdsFiles(directory, sealed) ? undefined : { ...sealed, directory }
  } catch {
    // Missing, incomplete, or from another release: setup makes a new one.
    return undefined
  }
}

/** Folders and links go from the manifest alone, so only files count. */
function holdsFiles(directory: string, { parts }: typeof Sealed.Type): boolean {
  return parts.every(({ pieces }) => pieces.every((piece) => {
    // The later slices of a file name the same file again.
    if (!("size" in piece) || piece.offset > 0) return true
    const stat = lstatSync(join(directory, "tree", piece.path), { throwIfNoEntry: false })
    return stat !== undefined && stat.isFile() && stat.size === piece.size
  }))
}

/** Removes the folders below `parent` that no run will continue. */
export function removeExpired(parent: string): void {
  if (!existsSync(parent)) return
  for (const name of readdirSync(parent)) {
    const directory = join(parent, name)
    if (Date.now() - statSync(directory).mtimeMs > EXPORT_LIFETIME_MS) removeExport(directory)
  }
}

/** Removes a staged tree, whose folders can be read-only as their source was. */
export function removeExport(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true })
  } catch {
    makeWritable(directory)
    rmSync(directory, { recursive: true, force: true })
  }
}

function makeWritable(directory: string): void {
  chmodSync(directory, 0o700)
  for (const entry of readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) makeWritable(join(directory, entry.name))
}

/** The content of one part: its pieces as JSON, then the bytes of each file
 *  slice in the same order. */
export function readPart({ directory, parts }: SealedExport, index: number): Uint8Array<ArrayBuffer> {
  const part = parts[index]
  if (part === undefined) throw new Error("The export has no such part.")
  const header = new TextEncoder().encode(JSON.stringify(part.pieces))
  const content = new Uint8Array(4 + header.length + part.bytes)
  new DataView(content.buffer).setUint32(0, header.length)
  content.set(header, 4)
  let at = 4 + header.length
  for (const piece of part.pieces) {
    if (!("length" in piece)) continue
    const file = openSync(join(directory, "tree", piece.path), "r")
    try {
      for (let read = 0; read < piece.length;) {
        const count = readSync(file, content, at + read, piece.length - read, piece.offset + read)
        if (count === 0) throw new Error("The copy that setup sends changed on this computer. Run setup again.")
        read += count
      }
    } finally {
      closeSync(file)
    }
    at += piece.length
  }
  return content
}
