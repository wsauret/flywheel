import { existsSync } from "node:fs"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { readGitMetadata } from "../../../../infra/platform/git-metadata.js"
import { generationOf, type ReviewSource } from "../facts.js"
import { COMMIT_ID } from "./git-reads.js"
import { Git, LIST_MAX_BYTES, output } from "./git-run.js"

export interface CheckoutOptions {
  readonly command: OwnedCommandRunner
  /** Whether the checkout is still the one that the source recorded. */
  readonly sameGeneration: (source: ReviewSource) => Promise<boolean>
}

interface StatusEntry {
  /** Git's own line, which names the modes and blobs of HEAD and the index. */
  readonly line: string
  readonly path: string
  /** What the session's tree takes for the path: its file, its absence, or nothing because the change is not the
   *  session's own. */
  readonly takes: "file" | "absence" | "nothing"
}

/** A live checkout of the session, as one status check found it. */
export interface CheckoutState {
  readonly git: Git
  /** The commit that is checked out. It is not the recorded one when somebody moved the checkout since then. */
  readonly head: string
  readonly merging: boolean
  readonly entries: readonly StatusEntry[]
}

/** The checkouts that can hold unpublished edits of the session, by the source that records each. */
export type Checkouts = ReadonlyMap<ReviewSource, CheckoutState>

// An entry names modes and blobs beside its path, so it is about three times as long as the path alone.
const STATUS_MAX_BYTES = 3 * LIST_MAX_BYTES
const STATUS = ["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty", "-z"]

function isMerging({ checkout }: ReviewSource): boolean {
  const metadata = readGitMetadata(join(checkout, ".git"))
  return metadata !== undefined && existsSync(join(metadata.gitDir, "MERGE_HEAD"))
}

/** The text after `count` fields that one space each ends. A path can hold spaces. */
function afterFields(line: string, count: number): string {
  let at = 0
  for (let i = 0; i < count; i++) at = line.indexOf(" ", at) + 1
  return line.slice(at)
}

function entryOf(line: string, merging: boolean): StatusEntry {
  if (line.startsWith("? ")) {
    const path = line.slice(2)
    // Another repository inside the checkout.
    return { line, path, takes: path.endsWith("/") ? "nothing" : "file" }
  }
  if (line.startsWith("u ")) return { line, path: afterFields(line, 10), takes: "nothing" }
  if (!line.startsWith("1 ")) throw new Error("Unknown Git status entry")
  // The index of an unfinished merge contains incoming work even without conflicts.
  return { line, path: afterFields(line, 8), takes: merging ? "nothing" : line[2] === "D" ? "absence" : "file" }
}

async function check(options: CheckoutOptions, source: ReviewSource, signal: AbortSignal): Promise<CheckoutState | undefined> {
  if (!await options.sameGeneration(source)) return undefined
  const git = new Git(source.checkout, options.command, signal)
  const lines = (await output(git, STATUS, undefined, STATUS_MAX_BYTES)).split("\0").filter(Boolean)
  const head = lines.find(line => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length)
  if (!head || !COMMIT_ID.test(head)) return undefined
  // Git writes the index of a merge before the file that says so.
  const merging = isMerging(source)
  return { git, head, merging, entries: lines.flatMap(line => line.startsWith("# ") ? [] : [entryOf(line, merging)]) }
}

/** One status check for each checkout that stands and where only this session worked. Only status reads the real index. */
export async function checkCheckouts(options: CheckoutOptions, sources: readonly ReviewSource[], signal: AbortSignal): Promise<Checkouts> {
  const latest = new Map(sources.map(source => [generationOf(source), source]))
  const checkouts = new Map<ReviewSource, CheckoutState>()
  for (const source of latest.values()) {
    const state = source.published || source.othersWorked ? undefined : await check(options, source, signal)
    if (state) checkouts.set(source, state)
  }
  return checkouts
}

/** Whether the checkout stayed on its commit and in its merge state since `state` was read. */
export async function stayed(options: CheckoutOptions, source: ReviewSource, { git, head, merging }: CheckoutState): Promise<boolean> {
  return await options.sameGeneration(source) && isMerging(source) === merging
    && (await output(git, ["rev-parse", "HEAD"])).trim() === head
}

const STATS_AT_ONCE = 64
/** How far the clock of a file system can be ahead of this one. A time beyond that was set by a program, and the next
 *  write of the file gives it another one. */
const CLOCKS_APART_MS = 120_000

/** A file system gives two writes within one of its steps the same time. The clock of a fine one moves at each tick of
 *  the system, at most 16 ms apart. A time in whole seconds can come from a coarse one, which counts up to two seconds. */
function isRecent(time: bigint, now: number): boolean {
  const stepMs = time % 1_000_000_000n === 0n ? 2_000 : 100
  return time >= BigInt(now - stepMs) * 1_000_000n && time <= BigInt(now + CLOCKS_APART_MS) * 1_000_000n
}

/** The commit that a submodule has checked out, read without Git, or undefined when its files do not say it plainly. */
async function submoduleHead(directory: string): Promise<string | undefined> {
  const metadata = readGitMetadata(join(directory, ".git"))
  if (!metadata) return undefined
  const text = (path: string) => readFile(path, "utf8").then(found => found.trim(), () => undefined)
  const head = await text(join(metadata.gitDir, "HEAD"))
  if (!head?.startsWith("ref: ")) return head && COMMIT_ID.test(head) ? head : undefined
  const ref = head.slice("ref: ".length)
  const id = await text(join(metadata.commonDir, ref))
    ?? (await text(join(metadata.commonDir, "packed-refs")))?.split("\n").find(line => line.endsWith(` ${ref}`))?.split(" ")[0]
  return id && COMMIT_ID.test(id) ? id : undefined
}

/** Names all that the session's trees take from `checkouts`, so that equal names mean equal trees. Take it before the
 *  files are read: an edit during that read then gives the next check another name. Undefined when a later change could
 *  leave the name as it is: a file whose last change is too recent to tell from a next one, or a submodule whose commit
 *  cannot be read, which status does not name. */
export async function nameOf(checkouts: Checkouts, now: () => number): Promise<string | undefined> {
  const hash = new Bun.CryptoHasher("sha256")
  for (const [source, state] of checkouts) {
    hash.update(JSON.stringify([source.id, state.head, state.merging, await state.git.checkoutRules()]))
    const files = []
    for (const { line, path, takes } of state.entries) {
      hash.update(`${line}\0`)
      if (takes !== "file") continue
      if (!line.startsWith("1 ") || line[5] !== "S") {
        files.push(join(source.checkout, path))
        continue
      }
      const head = await submoduleHead(join(source.checkout, path))
      if (!head) return undefined
      hash.update(`${head}\0`)
    }
    for (let at = 0; at < files.length; at += STATS_AT_ONCE) {
      const startedAt = now()
      for (const found of await Promise.all(files.slice(at, at + STATS_AT_ONCE).map(path => lstat(path, { bigint: true }).catch(() => undefined)))) {
        if (found && (isRecent(found.ctimeNs, startedAt) || isRecent(found.mtimeNs, startedAt))) return undefined
        hash.update(found ? `${found.ino} ${found.size} ${found.mtimeNs} ${found.ctimeNs}\0` : "missing\0")
      }
    }
  }
  return hash.digest("hex")
}
