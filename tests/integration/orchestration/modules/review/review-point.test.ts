import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { resolveSessionDir } from "../../../../../src/infra/platform/files/paths.js"
import type { Checkpoint } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { NEW_FOLDER_FILES } from "../../../../../src/orchestration/modules/review/git/new-folders.js"
import type { ReviewSource } from "../../../../../src/orchestration/modules/review/facts.js"
import type { ReviewScope } from "../../../../../src/protocol/modules/review/index.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { commit, empty, finished, git, reviewRepositories, sessionId, write } from "./_review-repository.js"

setDefaultTimeout(60_000)

const temporaryDirectory = temporaryDirectories()
const { repository, live } = reviewRepositories(temporaryDirectory)
const { signal } = new AbortController()

type Live = ReturnType<typeof live>
type Paths = readonly string[]

/** What Review opens on, which must be also what the totals count. */
async function shows(review: Live, sources: readonly ReviewSource[], checkpoint: Checkpoint): Promise<Paths> {
  const frame = await review.open(sources, checkpoint)
  const totals = await review.totals(sessionId, sources, checkpoint, signal)
  expect(totals).toMatchObject({ ok: true, value: { files: frame.files.length } })
  return frame.files.map(file => file.path)
}

async function finish(review: Live, sources: readonly ReviewSource[], checkpoint: Checkpoint, scope?: ReviewScope): Promise<Checkpoint> {
  const next = finished(checkpoint, await (await review.open(sources, checkpoint, scope)).finish())
  expect(next.points.size).toBe(1)
  return next
}

/** A branch of the session in a checkout of its own. */
function branch(root: string, source: ReviewSource, name: string): ReviewSource {
  const checkout = join(temporaryDirectory("review-branch-"), name)
  git(root, ["worktree", "add", "-q", "-b", name, checkout])
  const upstream = git(root, ["rev-parse", "HEAD"])
  return { ...source, id: name, checkout, start: upstream, upstream, head: upstream }
}

const committed = (source: ReviewSource, head: string): ReviewSource => ({ ...source, head, commits: [...source.commits, head] })

describe("the changes since a finished review", () => {
  test("hold no reviewed edit that is not committed, also after its commit and its publication", async () => {
    const root = repository()
    using review = live(root)
    const mine = branch(root, review.source, "mine")
    write(mine.checkout, { "a.txt": "mine\n" })
    const checkpoint = await finish(review, [mine], empty)
    expect(await shows(review, [mine], checkpoint)).toEqual([])
    const head = commit(mine.checkout, "Mine")
    expect(await shows(review, [committed(mine, head)], checkpoint)).toEqual([])
    git(root, ["merge", "-q", "--ff-only", "mine"])
    const next = { ...mine, id: "mine:next", upstream: head, head }
    expect(await shows(review, [{ ...committed(mine, head), published: true }, next], checkpoint)).toEqual([])
  })

  test("never hold the commits of others, also in a file that the session reviewed", async () => {
    const lines = (first: string, last: string) => `${first}\n${"same\n".repeat(8)}${last}\n`
    const root = repository({ "a.txt": lines("one", "two") })
    using review = live(root)
    const head = commit(root, "Mine", { "a.txt": lines("mine", "two") })
    const settled = { ...committed(review.source, head), published: true }
    const checkpoint = await finish(review, [settled], empty)
    const upstream = commit(root, "Theirs", { "a.txt": lines("mine", "theirs"), "theirs.txt": "theirs\n" })
    const sources = [settled, { ...review.source, id: "main:live", upstream, head: upstream }]
    expect(await shows(review, sources, checkpoint)).toEqual([])
    write(root, { "a.txt": lines("more", "theirs") })
    expect(await shows(review, sources, checkpoint)).toEqual(["a.txt"])
    expect((await (await review.open(sources, checkpoint)).patch("a.txt")).text).toContain("-mine\n+more\n")
  })

  test("never hold the reversal of reviewed work by another author", async () => {
    const lines = (first: string, last: string) => `${first}\n${"same\n".repeat(8)}${last}\n`
    const root = repository({ "a.txt": lines("one", "two"), "b.txt": "one\n" })
    using review = live(root)
    const mine = branch(root, review.source, "mine")
    const head = commit(mine.checkout, "Mine", { "a.txt": lines("mine", "two"), "b.txt": "mine\n" })
    const checkpoint = await finish(review, [committed(mine, head)], empty)
    git(root, ["merge", "-q", "--ff-only", "mine"])
    const landed = { ...committed(mine, head), published: true }
    // The reversal alone, then with a change of another line, and then of all files.
    for (const [path, text] of [["a.txt", lines("one", "two")], ["a.txt", lines("one", "theirs")], ["b.txt", "one\n"]] as const) {
      const upstream = commit(root, "Theirs", { [path]: text })
      expect(await shows(review, [landed, { ...review.source, id: "main:live", upstream, head: upstream }], checkpoint)).toEqual([])
    }
  })

  test("start at the same state after a rebase, the removal of the branch, its commits and its checkout, and scratch eviction", async () => {
    const root = repository()
    using review = live(root)
    const mine = branch(root, review.source, "mine")
    const first = commit(mine.checkout, "Mine", { "mine.txt": "mine\n" })
    write(mine.checkout, { "a.txt": "mine\n" })
    const checkpoint = await finish(review, [committed(mine, first)], empty)
    git(mine.checkout, ["add", "-A"])
    git(mine.checkout, ["commit", "-qm", "Mine too"])
    const upstream = commit(root, "Theirs", { "theirs.txt": "theirs\n" })
    git(mine.checkout, ["rebase", "-q", "main"])
    const head = git(mine.checkout, ["rev-parse", "HEAD"])
    const rebased = { ...mine, upstream, head, commits: git(mine.checkout, ["rev-list", "main..HEAD"]).split("\n") }
    for (const where of [root, mine.checkout]) git(where, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"])
    rmSync(join(root, ".git", "worktrees", "mine", "ORIG_HEAD"), { force: true })
    git(root, ["gc", "-q", "--prune=now"])
    expect(() => git(root, ["cat-file", "-e", first])).toThrow()
    rmSync(resolveSessionDir(sessionId, review.stateDir), { recursive: true })
    expect(await shows(review, [rebased], checkpoint)).toEqual([])
    git(root, ["merge", "-q", "--squash", "mine"])
    const squashed = commit(root, "Mine as one")
    git(root, ["worktree", "remove", "--force", mine.checkout])
    git(root, ["branch", "-qD", "mine"])
    git(root, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"])
    git(root, ["gc", "-q", "--prune=now"])
    rmSync(resolveSessionDir(sessionId, review.stateDir), { recursive: true })
    const last = { ...review.source, id: "main:live", upstream: squashed, head: squashed }
    expect(await shows(review, [last], checkpoint)).toEqual([])
  })

  test("hold work that lands later from an older checkout", async () => {
    const root = repository()
    using review = live(root)
    const child = branch(root, review.source, "child")
    const head = commit(root, "Mine", { "mine.txt": "mine\n" })
    const settled = { ...committed(review.source, head), published: true }
    const checkpoint = await finish(review, [settled, child], empty)
    expect(await shows(review, [settled, child], checkpoint)).toEqual([])
    const late = commit(child.checkout, "Child", { "child.txt": "child\n" })
    expect(await shows(review, [settled, committed(child, late)], checkpoint)).toEqual(["child.txt"])
    git(root, ["merge", "-q", "--no-edit", "child"])
    const merged = git(root, ["rev-parse", "HEAD"])
    const landed = [settled, { ...committed(child, late), published: true }, { ...review.source, id: "main:live", upstream: merged, head: merged }]
    expect(await shows(review, landed, checkpoint)).toEqual(["child.txt"])
  })

  test("hold the reversal of a reviewed edit, before and after its publication", async () => {
    const root = repository()
    using review = live(root)
    write(root, { "a.txt": "mine\n" })
    let checkpoint = await finish(review, [review.source], empty)
    git(root, ["checkout", "-q", "--", "a.txt"])
    expect(await shows(review, [review.source], checkpoint)).toEqual(["a.txt"])
    const head = commit(root, "Mine", { "a.txt": "mine\n" })
    const settled = { ...committed(review.source, head), published: true }
    checkpoint = await finish(review, [settled, { ...review.source, id: "main:live", upstream: head, head }], empty)
    git(root, ["revert", "--no-edit", "HEAD"])
    const reverted = git(root, ["rev-parse", "HEAD"])
    const sources = [settled, { ...review.source, id: "main:live", upstream: head, head: reverted, commits: [reverted], published: true }]
    expect(await shows(review, sources, checkpoint)).toEqual(["a.txt"])
  })

  test("hold a new change of a file that the finished review could not separate", async () => {
    const root = repository()
    using review = live(root)
    const mine = commit(root, "Mine", { "a.txt": "mine\n", "b.txt": "mine\n" })
    const upstream = commit(root, "Theirs", { "a.txt": "theirs\n" })
    const sources = [{ ...committed(review.source, mine), published: true }, { ...review.source, id: "main:live", upstream, head: upstream }]
    const checkpoint = await finish(review, sources, empty)
    expect(await review.open(sources, checkpoint)).toMatchObject({ files: [], others: [], warnings: [] })
    write(root, { "a.txt": "mine again\n" })
    const next = await review.open(sources, checkpoint)
    expect(next).toMatchObject({ files: [{ path: "a.txt" }], warnings: [] })
    expect((await next.patch("a.txt")).text).toContain("-theirs\n+mine again")
  })

  test("hold nothing after Finish, also of folders, binary files and renames that no client opened, and then only a later edit", async () => {
    const root = repository({ "a.txt": "one\n", "old.txt": "same\ncontent\nhere\n", "gone.txt": "one\n", "swap": "a file\n" })
    using review = live(root)
    const head = commit(root, "Mine", { "done.txt": "mine\n" })
    const sources = [{ ...committed(review.source, head), published: true }, { ...review.source, id: "main:live", upstream: head, head }]
    git(root, ["mv", "old.txt", "new.txt"])
    for (const path of ["gone.txt", "swap"]) rmSync(join(root, path))
    write(root, { "a.txt": "mine\n", "image.bin": "\0\x01", "swap/inside.txt": "now a folder\n" })
    for (let i = 0; i < NEW_FOLDER_FILES; i++) write(root, { [`generated/${i}`]: `${i}\n` })
    const frame = await review.open(sources)
    expect(frame.folders).toMatchObject([{ path: "generated" }])
    write(root, { "a.txt": "later\n" })
    const checkpoint = finished(empty, await frame.finish())
    expect(await shows(review, sources, checkpoint)).toEqual(["a.txt"])
    expect((await (await review.open(sources, checkpoint)).patch("a.txt")).text).toContain("-mine\n+later")
    expect(await shows(review, sources, await finish(review, sources, checkpoint))).toEqual([])
  })

  test("hold no edit that was there at Finish in a file that could not be separated", async () => {
    const root = repository()
    using review = live(root)
    const mine = commit(root, "Mine", { "a.txt": "mine\n", "b.txt": "mine\n" })
    const upstream = commit(root, "Theirs", { "a.txt": "theirs\n" })
    const sources = [{ ...committed(review.source, mine), published: true }, { ...review.source, id: "main:live", upstream, head: upstream }]
    write(root, { "a.txt": "mine again\n" })
    expect(await shows(review, sources, empty)).toEqual(["b.txt"])
    const checkpoint = await finish(review, sources, empty)
    expect(await shows(review, sources, checkpoint)).toEqual([])
    write(root, { "a.txt": "and again\n" })
    expect(await shows(review, sources, checkpoint)).toEqual(["a.txt"])
    expect((await (await review.open(sources, checkpoint)).patch("a.txt")).text).toContain("-mine again\n+and again")
  })

  test("hold nothing after Finish on all changes, also of an edit that was taken back since its review, with and without a usable point", async () => {
    for (const divergent of [false, true]) {
      const root = repository()
      using review = live(root)
      const sources = [review.source]
      if (divergent) {
        git(root, ["switch", "-q", "--orphan", "other"])
        const head = commit(root, "Apart", { "apart.txt": "mine\n" })
        git(root, ["switch", "-q", "main"])
        sources.push({ ...review.source, id: "other", start: head, upstream: head, head, published: true })
      }
      write(root, { "a.txt": "mine\n", "b.txt": "mine\n" })
      const first = await finish(review, sources, empty)
      git(root, ["checkout", "-q", "--", "a.txt"])
      write(root, { "b.txt": "more\n" })
      expect(await shows(review, sources, first)).toEqual(["a.txt", "b.txt"])
      const checkpoint = await finish(review, sources, first, "all")
      expect(await shows(review, sources, checkpoint)).toEqual([])
      expect((await review.open(sources, checkpoint, "all")).files.map(file => file.path)).toEqual(["b.txt"])
    }
  })

  test("hold nothing after Finish of more than the store takes, and show a later change also after scratch eviction", async () => {
    const root = repository()
    using review = live(root)
    write(root, { "a.txt": "mine\n" })
    const large = crypto.getRandomValues(new Uint8Array(65_536))
    writeFileSync(join(root, "large.bin"), Buffer.concat(Array.from({ length: 160 }, (_, i) => crypto.getRandomValues(large).with(0, i))))
    const checkpoint = await finish(review, [review.source], empty)
    const stored = [...checkpoint.points.values()].map(({ pack }) => pack?.content.bytes ?? Infinity)
    expect(stored[0]).toBeLessThan(100_000)
    const edit = async () => {
      writeFileSync(join(root, "large.bin"), Buffer.concat([await Bun.file(join(root, "large.bin")).bytes(), Buffer.from("more")]))
      const frame = await review.open([review.source], checkpoint)
      return frame.files.map(({ path, status }) => [path, status])
    }
    expect(await shows(review, [review.source], checkpoint)).toEqual([])
    await review.frames.dispose()
    for (const head of new Bun.Glob("**/HEAD").scanSync({ cwd: review.stateDir, absolute: true })) rmSync(join(head, ".."), { recursive: true })
    expect(await shows(review, [review.source], checkpoint)).toEqual([])
    expect(await edit()).toEqual([["large.bin", "modified"]])
    rmSync(resolveSessionDir(sessionId, review.stateDir), { recursive: true })
    expect(await edit()).toEqual([["large.bin", "added"]])
    write(root, { "a.txt": "more\n" })
    expect((await (await review.open([review.source], checkpoint)).patch("a.txt")).text).toContain("-mine\n+more")
  })

  test("never hold the files of others in a folder that took the place of a file that could not be separated", async () => {
    const root = repository({ d: "one\n", "a.txt": "one\n" })
    using review = live(root)
    const mine = commit(root, "Mine", { d: "mine\n", "a.txt": "mine\n" })
    git(root, ["rm", "-q", "d"])
    const upstream = commit(root, "Theirs", { "d/x": "theirs\n" })
    const sources = [{ ...committed(review.source, mine), published: true }, { ...review.source, id: "main:live", upstream, head: upstream }]
    const checkpoint = await finish(review, sources, empty)
    expect(await shows(review, sources, checkpoint)).toEqual([])
  })

  test("hold no reviewed work that the session did again after others reverted it, while the first branch is still open", async () => {
    const root = repository({ "a.txt": "one\n" })
    using review = live(root)
    const mine = branch(root, review.source, "mine")
    const open = committed(mine, commit(mine.checkout, "Mine", { "a.txt": "mine\n" }))
    git(root, ["merge", "-q", "--ff-only", "mine"])
    const upstream = commit(root, "Theirs", { "a.txt": "one\n" })
    const head = commit(root, "Mine again", { "a.txt": "mine\n" })
    const again = { ...review.source, id: "main:again", upstream, head, commits: [head] }
    expect(await shows(review, [open, again], empty)).toEqual(["a.txt"])
    const checkpoint = await finish(review, [open, again], empty)
    const sources = [open, { ...again, published: true }, { ...review.source, id: "main:live", upstream: head, head }]
    expect(await shows(review, sources, checkpoint)).toEqual([])
  })
  test("are the same when the session moves to a branch that does not hold the point", async () => {
    const root = repository()
    using review = live(root)
    const other = commit(root, "Theirs", { "theirs.txt": "theirs\n" })
    write(root, { "a.txt": "mine\n" })
    const source = { ...review.source, upstream: other, head: other }
    const checkpoint = await finish(review, [source], empty)
    git(root, ["reset", "-q", review.source.head])
    rmSync(join(root, "theirs.txt"))
    const moved = { ...source, upstream: review.source.head, head: review.source.head }
    expect(await shows(review, [moved], checkpoint)).toEqual([])
    write(root, { "a.txt": "more\n" })
    expect(await shows(review, [moved], checkpoint)).toEqual(["a.txt"])
  })

  test.each([false, true])("hold no commit that two sessions can have made once it was reviewed, while all changes still do (beside own work: %p)", async beside => {
    const root = repository()
    using review = live(root)
    const anybody = (path: string): ReviewSource => {
      const upstream = git(root, ["rev-parse", "HEAD"])
      const head = commit(root, "Anybody", { [path]: "anybody\n" })
      return { ...review.source, id: `shared:${head}`, upstream, head, commits: [head], shared: true }
    }
    const others = async (sources: readonly ReviewSource[], checkpoint: Checkpoint, scope?: ReviewScope) =>
      (await review.open(sources, checkpoint, scope)).others.map(file => file.path)
    const sources: ReviewSource[] = []
    if (beside) {
      const head = commit(root, "Mine", { "mine.txt": "mine\n" })
      sources.push({ ...committed(review.source, head), published: true })
    }
    sources.push(anybody("one.txt"))
    expect(await others(sources, empty)).toEqual(["one.txt"])
    let checkpoint = await finish(review, sources, empty)
    expect(await review.open(sources, checkpoint)).toMatchObject({ files: [], others: [] })
    expect(await others(sources, checkpoint, "all")).toEqual(["one.txt"])
    sources.push(anybody("two.txt"))
    expect(await others(sources, checkpoint)).toEqual(["two.txt"])
    checkpoint = await finish(review, sources, checkpoint)
    expect(await others(sources, checkpoint)).toEqual([])
    // A history that does not hold the point, whose next point does not extend it.
    git(root, ["switch", "-q", "--orphan", "other"])
    const apart = commit(root, "Apart", { "apart.txt": "theirs\n" })
    const moved = [{ ...review.source, id: "other", start: apart, upstream: apart, head: apart }, ...sources]
    expect(await others(moved, checkpoint)).toEqual([])
    checkpoint = await finish(review, moved, checkpoint)
    expect(await others(moved, checkpoint)).toEqual([])
    expect(await others(moved, checkpoint, "all")).toEqual(["one.txt", "two.txt"])
  })

  test("do not read squashed branches from before the point again, and show a branch that was rewritten since then without its reviewed work", async () => {
    const reading = async (count: number) => {
      const root = repository()
      using review = live(root)
      const sources: ReviewSource[] = []
      for (let i = 0; i < count; i++) {
        const upstream = git(root, ["rev-parse", "HEAD"])
        git(root, ["switch", "-q", "-c", `task${i}`])
        const head = commit(root, "Mine", { "again.txt": `${i}\n`, [`mine${i}.txt`]: "mine\n" })
        git(root, ["switch", "-q", "main"])
        git(root, ["merge", "-q", "--squash", `task${i}`])
        commit(root, "Squashed")
        sources.push({ ...review.source, id: `task:${i}`, upstream, head, commits: [head], pushed: true })
      }
      const upstream = commit(root, "Theirs", { "theirs.txt": "theirs\n" })
      sources.push({ ...review.source, id: "task:live", upstream, head: upstream })
      const checkpoint = await finish(review, sources, empty)
      review.spent()
      expect((await review.restarted()(sessionId, sources, checkpoint, signal))).toMatchObject({ ok: true, value: { files: 0 } })
      const started = review.spent()
      const last = sources[count - 1]!
      git(root, ["switch", "-q", `task${count - 1}`])
      const head = commit(root, "More", { "more.txt": "more\n" })
      git(root, ["switch", "-q", "main"])
      const rewritten = sources.with(count - 1, committed(last, head))
      expect(await shows(review, rewritten, checkpoint)).toEqual(["more.txt"])
      const next = await finish(review, rewritten, checkpoint)
      expect(await shows(review, rewritten, next)).toEqual([])
      return started
    }
    expect(await reading(20)).toEqual(await reading(3))
  })

  test("cost the same for any number of reviews and publications before the point, also after a restart of the service", async () => {
    const cost = async (reviews: number, publications: number) => {
      const root = repository()
      using review = live(root)
      const sources: ReviewSource[] = []
      let checkpoint: Checkpoint = empty
      for (let i = 0; i < Math.max(reviews, publications); i++) {
        const upstream = commit(root, "Theirs", { "theirs.txt": `${i}\n` })
        const head = i < publications ? commit(root, "Mine", { [`mine/${i % 7}.txt`]: `${i}\n` }) : upstream
        // Each review also holds an edit without a commit.
        write(root, { "edited.txt": `${i}\n` })
        if (i < publications) sources.push({ ...review.source, id: `main:${i}`, upstream, head, commits: [head], published: true })
        const at = [...sources, { ...review.source, id: "main:live", upstream: head, head }]
        if (i >= Math.max(reviews, publications) - reviews) checkpoint = await finish(review, at, checkpoint)
        rmSync(join(root, "edited.txt"), { force: true })
      }
      const head = git(root, ["rev-parse", "HEAD"])
      const all = [...sources, { ...review.source, id: "main:live", upstream: head, head }]
      write(root, { "edited.txt": "mine\n" })
      // The next process of the service knows nothing of the last one.
      rmSync(resolveSessionDir(sessionId, review.stateDir), { recursive: true })
      const restarted = review.restarted()
      const read = async () => {
        review.spent()
        const answer = await restarted(sessionId, all, checkpoint, signal)
        return { answer, started: review.spent() }
      }
      const first = await read()
      write(root, { "edited.txt": "mine\nmore\n" })
      return { first, edit: await read(), bytes: JSON.stringify([...checkpoint.points.values()].map(({ pack, settled, ...point }) => point)).length }
    }
    const small = await cost(1, 3)
    expect(small.edit.answer).toMatchObject({ ok: true, value: { files: 1 } })
    expect(await cost(40, 3)).toEqual(small)
    expect(await cost(1, 100)).toEqual(small)
  // The history of 100 publications takes more than a minute to make on a Mac.
  }, 240_000)
})