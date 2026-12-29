import { Option, Redacted, Schema } from "effect"
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs"
import { dirname, isAbsolute, join, posix } from "node:path"

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { serveLaneFor } from "../../../../../infra/platform/cli-subprocess.js"
import { canonicalPathWithMissingTail } from "../../../../../infra/platform/files/canonical-path.js"
import type { StartupDirectories } from "../../../../../infra/platform/files/directory-authorities.js"
import { projectEntryDir } from "../../../../../infra/platform/files/project-state-directory.js"
import { listProject, PROJECT_LISTS } from "../../../../../infra/projects/project-listing.js"
import { changeProject, openProject } from "../../../../../infra/projects/project-records.js"
import type { MachineSetupHost } from "../../../../module-contract/cli-contribution.js"
import { EVENT_STORE_MEMBER } from "../../../../workspace-state/store-files.js"
import { remoteIdentityFrom } from "../../pairing/remote-identity.js"
import { readRemotePairingStore } from "../../remote-pairing-store.js"
import { readPart, removeExpired, removeExport, stagedUnit, TransferPieces, type SealedExport } from "./machine-export.js"
import { transferProgress, type ProgressTerminal } from "./transfer-progress.js"

/** The one route by which setup's files reach the machine: one SSH run whose
 *  input is a header and then each part, compressed, and whose output says
 *  which parts arrived (PI-REMOTE-050). */

const log = Log.create({ service: "machine-transfer" })
const MARKER = "flywheel-transfer "
const RECEIVE = '"$HOME/.local/bin/flywheel" remote machines setup --receive'
/** Parts sent ahead of the machine's word, so the link never waits for it. */
const PARTS_AHEAD = 4
const MAX_FRAME_BYTES = 64 * 1024 * 1024

const Header = Schema.fromJsonString(Schema.Struct({
  id: Schema.NonEmptyString,
  parts: Schema.Int,
  units: Schema.Array(Schema.Struct({
    to: Schema.NonEmptyString,
    project: Schema.optionalKey(Schema.Struct({ root: Schema.NonEmptyString, label: Schema.NonEmptyString })),
    data: Schema.optionalKey(Schema.Struct({ project: Schema.NonEmptyString, path: Schema.NonEmptyString })),
  })),
}))
const AnswerLine = Schema.fromJsonString(Schema.Union([
  /** `takesDataApart`: this build places a unit with `data`. A build without this field would count the project as
   *  complete without that unit. */
  Schema.Struct({ received: Schema.Int, takesDataApart: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ unit: Schema.String, result: Schema.Literals(["copied", "kept", "failed"]) }),
  Schema.Struct({ placement: Schema.String }),
]))
type Answer = typeof AnswerLine.Type
/** The answer that one line of the machine's output holds, if any. */
const answerIn = (line: string): Answer | undefined => line.startsWith(MARKER) ? Option.getOrUndefined(Schema.decodeUnknownOption(AnswerLine)(line.slice(MARKER.length))) : undefined
/** What became of each unit that needs no other try, by its index. */
const SettledUnits = Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.Int, Schema.Literals(["copied", "kept"])])))

export interface TransferResult {
  /** The id by which the relay names the project that arrived. */
  readonly placement?: string
  readonly kept: readonly string[]
  readonly failed: readonly string[]
}

/** What stops a clone whose data an earlier release on the machine cannot place. */
export const DATA_APART_REFUSED = "The repository has files in the project's .flywheel folder that differ from what Flywheel keeps for the project, and the machine's release of Flywheel cannot hold both. Update Flywheel on the machine, then run setup again."

/** Whether the machine can place project data apart from the checkout. An
 *  upload without parts asks it, and leaves nothing at any place there. */
export async function takesDataApart(host: MachineSetupHost): Promise<boolean> {
  let takes = false
  async function* nothing(): AsyncGenerator<Redacted.Redacted<Uint8Array>> { yield headerFrame({ id: "question", parts: [], units: [] }) }
  const run = await host.start(RECEIVE, {
    output: (line) => {
      const answer = answerIn(line)
      if (answer !== undefined && "received" in answer) takes = answer.takesDataApart === true
    },
    say: host.error,
  }, nothing())
  try {
    if (await run.exited !== 0) throw new Error("The machine did not say what it can receive. Run setup again.")
  } finally {
    await run.end()
  }
  return takes
}

/** Sends `sealed`, from its first part that the machine does not hold. The
 *  export is removed once every unit is in its place or was there before.
 *  Else it stays for the next run, which sends no part again. Rejects when
 *  the upload stops, and before the first part when the machine cannot place
 *  all of it. */
export async function sendExport(host: MachineSetupHost, sealed: SealedExport, terminal: ProgressTerminal): Promise<TransferResult> {
  const startedAt = Date.now()
  const { parts } = sealed
  const total = parts.reduce((sum, { bytes }) => sum + bytes, 0)
  const doneAt = (count: number): number => parts.slice(0, count).reduce((sum, { bytes }) => sum + bytes, 0)
  let progress: ReturnType<typeof transferProgress> | undefined
  let received = -1
  let resumed = 0
  let placement: string | undefined
  let refused = false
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
        refused = sealed.units.some(({ data }) => data !== undefined) && answer.takesDataApart !== true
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
    yield headerFrame(sealed)
    await confirmed(0)
    // The input ends here, so the machine places nothing.
    if (refused) return
    for (let index = received; index < parts.length; index += 1) {
      await confirmed(index - PARTS_AHEAD + 1)
      yield frame(await Bun.zstdCompress(readPart(sealed, index)))
    }
  }

  const run = await host.start(RECEIVE, {
    output: (line) => {
      const answer = answerIn(line)
      if (answer !== undefined) answered(answer)
    },
    say: (line) => {
      terminal.status?.("")
      host.error(line)
    },
  }, input())
  try {
    const status = await run.exited
    if (refused) {
      log.warn("an upload was refused, because the machine cannot place the project's data apart from its checkout", { parts: parts.length })
      throw new Error(DATA_APART_REFUSED)
    }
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

function headerFrame({ id, parts, units }: Pick<SealedExport, "id" | "parts" | "units">): Redacted.Redacted<Uint8Array> {
  const header = { id, parts: parts.length, units: units.map(({ to, project, data }) => ({ to, ...(project ? { project } : {}), ...(data ? { data } : {}) })) }
  return frame(new TextEncoder().encode(JSON.stringify(header)))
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
 *  only when this upload put it there with all its data. While a unit has no
 *  place, the received files wait for the next run. After that, only the count
 *  of parts and the settled units stay until they expire, so that a run whose
 *  last answers got lost hears them again. No message quotes the input. */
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
  answer({ received, takesDataApart: true })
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
      settled.set(index, settled.get(index) ?? placeUnit(index))
    } catch (cause) {
      log.warn("a received item could not be put in its place", { error: errorMessage(cause) })
    }
    writeFileSync(settledFile, JSON.stringify([...settled]), { mode: 0o600 })
    answer({ unit: unit.to, result: settled.get(index) ?? "failed" })
  }
  for (const [index, { project }] of units.entries()) {
    // An open before the project's data is in its entry would start a new store there.
    const isWhole = units.every(({ data }, at) => data?.project !== project?.root || settled.has(at))
    if (project && settled.get(index) === "copied" && isWhole) answer({ placement: await listImport(userDataRoot, project) })
  }
  if (settled.size === units.length) removeExport(join(directory, "tree"))

  function placeUnit(index: number): "copied" | "kept" {
    const unit = units[index]
    if (unit === undefined) throw new Error("The upload has no such unit.")
    const staged = stagedUnit(directory, index)
    if (unit.data === undefined) return place(staged, unit.to)
    const { project, path } = unit.data
    const tree = settled.get(units.findIndex((other) => other.project?.root === project))
    if (tree === undefined) throw new Error("the project of the data has no place yet")
    // Another project is at that place, and it keeps its own data.
    return tree === "kept" ? "kept" : placeData(join(staged, path), userDataRoot, project)
  }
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

/** Puts the staged data folder of the project at `root` into the project's
 *  entry, where the machine finds a store before it looks in the project's
 *  folder. The store goes last, because an entry with it is complete, so
 *  a run that was cut goes on here. An entry with a store keeps its own data. */
function placeData(staged: string, userDataRoot: string, root: string): "copied" | "kept" {
  const entry = projectEntryDir(userDataRoot, openProject(userDataRoot, canonicalPathWithMissingTail(root)).id)
  const names = existsSync(staged) ? readdirSync(staged).filter((name) => name.toLowerCase() !== PROJECT_LISTS) : []
  const others = names.filter((name) => name !== EVENT_STORE_MEMBER)
  const store = names.filter((name) => name === EVENT_STORE_MEMBER)
  if (store.length > 0 && existsSync(join(entry, EVENT_STORE_MEMBER))) return "kept"
  for (const name of [...others, ...store]) if (!existsSync(join(entry, name))) renameSync(join(staged, name), join(entry, name))
  return "copied"
}

async function listImport(userDataRoot: string, { root, label }: { readonly root: string; readonly label: string }): Promise<string> {
  const lane = serveLaneFor(process.execPath)
  const identity = await remoteIdentityFrom(readRemotePairingStore(userDataRoot, lane))
  const { id } = openProject(userDataRoot, canonicalPathWithMissingTail(root))
  const project = changeProject(userDataRoot, id, (record) => ({ ...record, label }))
  if (!project) throw new Error(`The project could not be recorded: ${root}`)
  listProject(userDataRoot, project, lane, Date.now())
  return identity.placementId(project.address.name)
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
