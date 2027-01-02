import { HashMap } from "effect"
import { basename, dirname } from "node:path"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { activeClaims } from "./claims.js"
import type { ReviewChange } from "./facts.js"
import { sameGeneration } from "./generation.js"
import { COMMITS_MAX } from "./git/git-reads.js"
import { Git, GitRefused, LIST_MAX_BYTES, output } from "./git/git-run.js"
import type { ReviewSource } from "./ownership.js"

/** A linked checkout where the session may work although no chat owns it, such as a detached one. */
export type UnclaimedCheckout = Extract<ReviewChange, { type: "review.checkout.unclaimed" }>["payload"]
type UnclaimedCommits = Extract<ReviewChange, { type: "review.commits.unclaimed" }>["payload"]

export interface Unclaimed {
  readonly checkouts: readonly UnclaimedCheckout[]
  /** Commits that the session may have made in a checkout that it does not own. */
  readonly commits: readonly UnclaimedCommits[]
  /** How many of `commits` the person finished reviewing. They are not named again. */
  readonly finished: number
}

/** How many commits one sentence names. */
const NAMED_MAX = 3

/** Says what Review leaves out of the work that the session may have done, from what Git holds now. A commit that is part
 *  of the session's own branch, or that no branch and no checkout has any more, is not left out. Neither is a checkout
 *  that is gone, clean, or owned by a chat, or a commit recorded before the last finished review. Without unclaimed work
 *  it starts no process. An abort rejects. */
export async function unclaimedWork(run: OwnedCommandRunner, reader: AsyncEventStateReadSurface, { sources, unclaimed }: { readonly sources: readonly ReviewSource[]; readonly unclaimed: Unclaimed }, signal: AbortSignal): Promise<string[]> {
  if (!unclaimed.checkouts.length && !unclaimed.commits.length) return []
  const settled = new Set([...sources, ...unclaimed.commits.slice(0, unclaimed.finished)].flatMap(({ commits }) => commits))
  const claims = await activeClaims(reader)
  const edited: UnclaimedCheckout[] = []
  const commits = new Map<string, Set<string>>()
  const leaveOut = (commonDir: string, found: readonly string[]) => {
    const known = commits.get(commonDir) ?? new Set()
    for (const commit of found) if (!settled.has(commit)) known.add(commit)
    commits.set(commonDir, known)
  }
  for (const { commonDir, commits: made } of unclaimed.commits) leaveOut(commonDir, made)
  for (const place of unclaimed.checkouts) {
    if (HashMap.has(claims, place.checkout) || !await sameGeneration(place)) continue
    const git = new Git(place.checkout, run, signal)
    try {
      if ((await git.run(["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=dirty"], 1024)).stdout) edited.push(place)
      leaveOut(place.commonDir, await commitsOnlyIn(git, place.start))
    } catch {
      signal.throwIfAborted()
      // What Git cannot tell just now may still be the session's work.
      if (!edited.includes(place)) edited.push(place)
    }
  }
  const sentences: string[] = []
  for (const [commonDir, found] of commits) {
    const left = await stillHeld(new Git(commonDir, run, signal), [...found])
    if (!left.length) continue
    const rest = left.length - NAMED_MAX
    const names = left.slice(0, NAMED_MAX).map(commit => commit.slice(0, 9)).join(", ") + (rest > 0 ? ` and ${rest} more` : "")
    sentences.push(left.length === 1
      ? `${labelOf(commonDir)}: Commit ${names} is not included. Review cannot confirm that this session made it.`
      : `${labelOf(commonDir)}: ${left.length} commits are not included (${names}). Review cannot confirm that this session made them.`)
  }
  return [...sentences, ...edited.map(({ commonDir, checkout }) =>
    `${labelOf(commonDir)}: The uncommitted edits in ${checkout} are not included. Review cannot tell who made them.`)]
}

const labelOf = (commonDir: string) => basename(dirname(commonDir))

/** The commits since `start` that no remote and no other branch has. */
async function commitsOnlyIn(git: Git, start: string): Promise<string[]> {
  const branch = (await git.run(["symbolic-ref", "--quiet", "--short", "HEAD"], 4096, [0, 1])).stdout.trim()
  return lines(await output(git, ["rev-list", `--max-count=${COMMITS_MAX}`, "HEAD", "--not", start, ...(branch ? [`--exclude=${branch}`] : []), "--branches", "--remotes"]))
}

/** Those of `commits` that a ref or the HEAD of a checkout still reaches. A repository that is gone holds none. */
async function stillHeld(git: Git, commits: readonly string[]): Promise<string[]> {
  const held: string[] = []
  try {
    for (let at = 0; at < commits.length; at += COMMITS_MAX) {
      const some = commits.slice(at, at + COMMITS_MAX)
      const found = lines(await output(git, ["cat-file", "--batch-check=%(objectname)"], some.join("\n") + "\n")).filter(line => !line.endsWith(" missing"))
      if (!found.length) continue
      const lost = new Set(lines((await git.run(["rev-list", ...found, "--not", "--all"], LIST_MAX_BYTES)).stdout))
      held.push(...found.filter(commit => !lost.has(commit)))
    }
    return held
  } catch (error) {
    git.signal.throwIfAborted()
    return error instanceof GitRefused && error.refusal.kind === "not-a-repository" ? [] : [...commits]
  }
}

const lines = (text: string) => text.split("\n").filter(Boolean)
