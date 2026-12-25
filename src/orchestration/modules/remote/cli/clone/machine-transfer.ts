import { Option, Redacted, Schema } from "effect"
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs"
import { dirname, isAbsolute, join, posix } from "node:path"

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { serveLaneFor } from "../../../../../infra/platform/cli-subprocess.js"
import type { StartupDirectories } from "../../../../../infra/platform/files/directory-authorities.js"
import { createAccountProjectRegistry } from "../../../../app-service/account/account-project-registry.js"
import type { MachineSetupHost } from "../../../../module-contract/cli-contribution.js"
import { remoteIdentityFrom } from "../../pairing/remote-identity.js"
import { readRemotePairingStore } from "../../remote-pairing-store.js"
import { readPart, removeExpired, removeExport, stagedUnit, TransferPieces, type SealedExport } from "./machine-export.js"
import { transferProgress, type ProgressTerminal } from "./transfer-progress.js"

/** The one route by which setup's files reach the machine: one SSH run whose
 *  input is a header and then each part, compressed, and whose output says
 *  which parts arrived (PI-REMOTE-050). */

const log = Log.create({ service: "machine-transfer" })
const MARKER = "flywheel-transfer "
/** Parts sent ahead of the machine's word, so the link never waits for it. */
const PARTS_AHEAD = 4
const MAX_FRAME_BYTES = 64 * 1024 * 1024

const Header = Schema.fromJsonString(Schema.Struct({
  id: Schema.NonEmptyString,
  parts: Schema.Int,
  units: Schema.Array(Schema.Struct({
    to: Schema.NonEmptyString,
    project: Schema.optionalKey(Schema.Struct({ root: Schema.NonEmptyString, label: Schema.NonEmptyString })),
  })),
}))
const AnswerLine = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ received: Schema.Int }),
  Schema.Struct({ unit: Schema.String, result: Schema.Literals(["copied", "kept", "failed"]) }),
  Schema.Struct({ placement: Schema.String }),
]))
type Answer = typeof AnswerLine.Type
/** What became of each unit that needs no other try, by its index. */
const SettledUnits = Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.Int, Schema.Literals(["copied", "kept"])])))

export interface TransferResult {
  /** The id by which the relay names the project that arrived. */
  readonly placement?: string
  readonly kept: readonly string[]
  readonly failed: readonly string[]
}

/** Sends `sealed`, from its first part that the machine does not hold. The
 *  export is removed once every unit is in its place or was there before.
 *  Else it stays for the next run, which sends no part again. Rejects when
 *  the upload stops. */
export async function sendExport(host: MachineSetupHost, sealed: SealedExport, terminal: ProgressTerminal): Promise<TransferResult> {
  const startedAt = Date.now()
  const { parts } = sealed
  const total = parts.reduce((sum, { bytes }) => sum + bytes, 0)
  const doneAt = (count: number): number => parts.slice(0, count).reduce((sum, { bytes }) => sum + bytes, 0)
  let progress: ReturnType<typeof transferProgress> | undefined
  let received = -1
  let resumed = 0
  let placement: string | undefined
  const kept: string[] = []
  const failed: string[] = []
  let heard = Promise.withResolvers<void>()

  const answered = (answer: Answer): void => {
    if ("placement" in answer) placement = answer.placement
    else if ("unit" in answer) {
      if (answer.result !== "copied") (answer.result === "kept" ? kept : failed).push(answer.unit)
    } else {
      if (progress === undefined) {
        resumed = answer.received
        progress = transferProgress(terminal, total, doneAt(resumed))
        if (resumed > 0) terminal.print("Continuing the upload that stopped.")
      }
      received = answer.received
      const section = parts[Math.min(received, parts.length - 1)]?.section
      if (section !== undefined) progress.received(section, doneAt(received))
      heard.resolve()
      heard = Promise.withResolvers()
    }
  }

  /** Waits until the machine confirmed `count` parts. */
  async function confirmed(count: number): Promise<void> {
    for (;;) {
      if (received >= count) return
      await heard.promise
    }
  }

  async function* input(): AsyncGenerator<Redacted.Redacted<Uint8Array>> {
    const header = { id: sealed.id, parts: parts.length, units: sealed.units.map(({ to, project }) => ({ to, ...(project ? { project } : {}) })) }
    yield frame(new TextEncoder().encode(JSON.stringify(header)))
    await confirmed(0)
    for (let index = received; index < parts.length; index += 1) {
      await confirmed(index - PARTS_AHEAD + 1)
      yield frame(await Bun.zstdCompress(readPart(sealed, index)))
    }
  }

  const run = await host.start('"$HOME/.local/bin/flywheel" remote machines setup --receive', {
    output: (line) => {
      if (!line.startsWith(MARKER)) return
      const answer = Schema.decodeUnknownOption(AnswerLine)(line.slice(MARKER.length))
      if (Option.isSome(answer)) answered(answer.value)
    },
    say: (line) => {
      terminal.status?.("")
      host.error(line)
    },
  }, input())
  try {
    const status = await run.exited
    if (status !== 0 || received < parts.length) {
      log.warn("an upload to a machine stopped", { received: Math.max(received, 0), parts: parts.length, status, durationMs: Date.now() - startedAt })
      throw new Error("The upload stopped. Run setup again to continue it from here.")
    }
  } finally {
    progress?.end()
    await run.end()
  }
  if (failed.length === 0) removeExport(sealed.directory)
  log.info("an upload to a machine finished", { bytes: total, parts: parts.length, resumed, units: sealed.units.length, kept: kept.length, failed: failed.length, durationMs: Date.now() - startedAt })
  return { ...(placement === undefined ? {} : { placement }), kept, failed }
}

function frame(bytes: Uint8Array): Redacted.Redacted<Uint8Array> {
  const framed = new Uint8Array(4 + bytes.length)
  new DataView(framed.buffer).setUint32(0, bytes.length)
  framed.set(bytes, 4)
  return Redacted.make(framed)
}

/** On the machine, as the SSH user: writes the parts into a private folder
 *  that outlives a lost connection, and then puts each unit in its place with
 *  one rename. Whatever is at that place already stays. A project is listed
 *  only when this upload put it there. While a unit has no place, the
 *  received files wait for the next run. After that, only the count of parts
 *  and the settled units stay until they expire, so that a run whose last
 *  answers got lost hears them again. No message quotes the input. */
export async function receiveExport(input: ReadableStream<Uint8Array>, { userDataRoot }: Pick<StartupDirectories, "userDataRoot">, print: (line: string) => void): Promise<void> {
  const answer = (value: Answer): void => { print(MARKER + JSON.stringify(value)) }
  const frames = readFrames(input)
  const first = await frames.next()
  const header = first.done ? Option.none() : Schema.decodeUnknownOption(Header)(new TextDecoder().decode(first.value))
  if (Option.isNone(header) || !/^[\w-]+$/.test(header.value.id)) throw new Error("The upload is incomplete or unreadable.")
  const { id, parts, units } = header.value
  const uploads = join(userDataRoot, "uploads")
  removeExpired(uploads)
  const directory = join(uploads, id)
  const count = join(directory, "received")
  mkdirSync(join(directory, "tree"), { recursive: true, mode: 0o700 })
  let received = existsSync(count) ? Number(readFileSync(count, "utf8")) : 0
  answer({ received })
  for await (const part of frames) {
    writePart(join(directory, "tree"), await Bun.zstdDecompress(part))
    received += 1
    writeFileSync(count, String(received), { mode: 0o600 })
    answer({ received })
  }
  if (received !== parts) throw new Error("The upload ended early.")
  const settledFile = join(directory, "settled.json")
  const settled = new Map(existsSync(settledFile) ? Schema.decodeUnknownSync(SettledUnits)(readFileSync(settledFile, "utf8")) : [])
  for (const [index, unit] of units.entries()) {
    try {
      settled.set(index, settled.get(index) ?? place(stagedUnit(directory, index), unit.to))
    } catch (cause) {
      log.warn("a received item could not be put in its place", { error: errorMessage(cause) })
    }
    writeFileSync(settledFile, JSON.stringify([...settled]), { mode: 0o600 })
    const result = settled.get(index) ?? "failed"
    answer({ unit: unit.to, result })
    if (unit.project && result === "copied") answer({ placement: await listProject(userDataRoot, unit.project) })
  }
  if (settled.size === units.length) removeExport(join(directory, "tree"))
}

/** Puts one staged unit at `to`. A staged unit that is gone was placed by a
 *  run that lost its connection before it could say so. */
function place(staged: string, to: string): "copied" | "kept" {
  if (!isAbsolute(to)) throw new Error("not an absolute path")
  const stagedMode = lstatSync(staged, { throwIfNoEntry: false })
  if (stagedMode === undefined) return "copied"
  if (lstatSync(to, { throwIfNoEntry: false }) !== undefined) return "kept"
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
  renameSync(staged, to)
  return "copied"
}

async function listProject(userDataRoot: string, { root, label }: { readonly root: string; readonly label: string }): Promise<string> {
  const identity = await remoteIdentityFrom(readRemotePairingStore(userDataRoot, serveLaneFor(process.execPath)))
  const registry = createAccountProjectRegistry({ userDataRoot })
  try {
    return identity.placementId((await registry.record({ projectRoot: root, label })).projectRoot)
  } finally {
    await registry.dispose()
  }
}

function writePart(tree: string, content: Uint8Array): void {
  const length = new DataView(content.buffer, content.byteOffset).getUint32(0)
  const pieces = Schema.decodeUnknownOption(TransferPieces)(new TextDecoder().decode(content.subarray(4, 4 + length)))
  if (Option.isNone(pieces)) throw new Error("The upload is incomplete or unreadable.")
  let at = 4 + length
  for (const piece of pieces.value) {
    if (posix.normalize(piece.path) !== piece.path || isAbsolute(piece.path) || piece.path.startsWith("..")) throw new Error("The upload names a path outside its folder.")
    const path = join(tree, piece.path)
    if ("directory" in piece) {
      // The folder must take its files, so the owner's own bits stay on.
      mkdirSync(path, { recursive: true })
      chmodSync(path, piece.mode | 0o700)
    } else if ("link" in piece) {
      rmSync(path, { force: true })
      symlinkSync(piece.link, path)
    } else {
      // A part that was written but not counted comes again. A read-only
      // file from that time must open once more.
      if (piece.offset === 0) rmSync(path, { force: true })
      else chmodSync(path, 0o600)
      const file = openSync(path, piece.offset === 0 ? "wx" : "r+", 0o600)
      try {
        for (let written = 0; written < piece.length;) written += writeSync(file, content, at + written, piece.length - written, piece.offset + written)
      } finally {
        closeSync(file)
      }
      at += piece.length
      if (piece.offset + piece.length === piece.size) {
        utimesSync(path, piece.mtimeMs / 1000, piece.mtimeMs / 1000)
        chmodSync(path, piece.mode)
      }
    }
  }
}

/** Splits the input into its frames. An input that ends inside a frame ends
 *  the frames there, as the connection did.
 *  @yields {Uint8Array} each whole frame, without its length */
async function* readFrames(input: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  let chunks: Uint8Array[] = []
  let held = 0
  let wanted: number | undefined
  const take = (count: number): Uint8Array => {
    const all = chunks.length === 1 && chunks[0] !== undefined ? chunks[0] : Buffer.concat(chunks)
    chunks = [all.subarray(count)]
    held -= count
    return all.subarray(0, count)
  }
  for await (const chunk of input) {
    chunks.push(chunk)
    held += chunk.length
    for (;;) {
      if (wanted === undefined) {
        if (held < 4) break
        const size = take(4)
        wanted = new DataView(size.buffer, size.byteOffset).getUint32(0)
        if (wanted > MAX_FRAME_BYTES) throw new Error("The upload is incomplete or unreadable.")
      }
      if (held < wanted) break
      const body = take(wanted)
      wanted = undefined
      yield body
    }
  }
}
