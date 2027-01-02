import { expect, setDefaultTimeout, test } from "bun:test"
import { rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { serialize } from "node:v8"
import type { Checkpoint } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { NEW_FOLDER_FILES } from "../../../../../src/orchestration/modules/review/git/new-folders.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { resolveSessionDir } from "../../../../../src/infra/platform/files/paths.js"
import { createGitTotals } from "../../../../../src/orchestration/modules/review/git/totals.js"
import { reviewTrees } from "../../../../../src/orchestration/modules/review/git/trees.js"
import type { ReviewSource } from "../../../../../src/orchestration/modules/review/facts.js"
import { commit, empty, finished, git, reviewRepositories, sessionId, write } from "./_review-repository.js"

setDefaultTimeout(60_000)

const temporaryDirectory = temporaryDirectories()
const { repository, live } = reviewRepositories(temporaryDirectory)
const { signal } = new AbortController()

test("the totals are those of what Review opens on, with new folders counted by file, before and after a finished review", async () => {
  const root = repository({ "a.txt": "one\ntwo\nthree\n", "gone.txt": "nobody\nneeds this\n", "moved.txt": "same\ncontent\nhere\n" })
  using review = live(root)
  const total = async (checkpoint: Checkpoint = empty) => {
    const answer = await review.totals(sessionId, [review.source], checkpoint, signal)
    if (!answer.ok) throw new Error(answer.error)
    return answer.value
  }
  expect(await total()).toEqual({ files: 0, additions: 0, deletions: 0 })
  git(root, ["mv", "moved.txt", "renamed.txt"])
  rmSync(join(root, "gone.txt"))
  write(root, { "a.txt": "one\nTWO\nthree\n", "untracked.txt": "x\ny\n", "image.bin": "\0\x01" })
  for (let i = 0; i < NEW_FOLDER_FILES; i++) write(root, { [`generated/${i}`]: `${i}\n` })
  const index = join(root, ".git", "index")
  const before = await Bun.file(index).bytes()
  // The agent's own Git holds the lock, and the read neither waits for it nor fails.
  writeFileSync(`${index}.lock`, "")
  // An open Review reads the same private store at the same time.
  const [all, frame, again] = await Promise.all([total(), review.open(), total()])
  rmSync(`${index}.lock`)
  expect(all).toEqual({ files: 5 + NEW_FOLDER_FILES, additions: 3 + NEW_FOLDER_FILES, deletions: 3 })
  expect(again).toEqual(all)
  expect(await Bun.file(index).bytes()).toEqual(before)
  const listed = (key: "additions" | "deletions") => frame.files.reduce((sum, file) => sum + file[key], 0)
  expect(frame.files).toHaveLength(all.files - NEW_FOLDER_FILES)
  expect([listed("additions"), listed("deletions")]).toEqual([all.additions - NEW_FOLDER_FILES, all.deletions])
  const finish = await frame.finish()
  const checkpoint = finished(empty, finish)
  expect(await total(checkpoint)).toEqual({ files: 0, additions: 0, deletions: 0 })
  write(root, { "untracked.txt": "x\ny\nz\n" })
  expect(await total(checkpoint)).toEqual({ files: 1, additions: 1, deletions: 0 })
})

test("the totals of a chat without its own branch are empty, and lost history refuses them", async () => {
  const root = repository()
  using review = live(root)
  write(root, { "a.txt": "edited\n" })
  expect(await review.totals("other", [review.source], empty, signal)).toEqual({ ok: true, value: { files: 0, additions: 0, deletions: 0 } })
  expect(await review.totals(sessionId, [{ ...review.source, head: "f".repeat(40) }], empty, signal)).toMatchObject({ ok: false, kind: "revision-gone" })
})

type Live = ReturnType<typeof live>

/** What one trigger answers and starts. */
async function trigger(review: Live, sources: readonly ReviewSource[], checkpoint: Checkpoint = empty, totals = review.totals) {
  review.spent()
  const answer = await totals(sessionId, sources, checkpoint, signal)
  if (!answer.ok) throw new Error(answer.error)
  return { value: answer.value, started: review.spent() }
}

/** A status check, with the read of the repository's filters that it must not run. */
const CHECK = ["config", "status"]

test("an unchanged session costs one status check, and every kind of change is read and equals what Review opens on", async () => {
  const root = repository({ "a.txt": "one\ntwo\nthree\n", "b.txt": "b\n", "gone.txt": "gone\n" })
  using review = live(root)
  let source: ReviewSource = review.source
  let checkpoint: Checkpoint = empty
  /** Reads the change, compares it with a fresh Review, and then reads the same state again. */
  const reads = async (files: number, additions: number, deletions: number) => {
    const changed = await trigger(review, [source], checkpoint)
    expect(changed.started.length).toBeGreaterThan(CHECK.length)
    expect(changed.value).toEqual({ files, additions, deletions })
    const frame = await review.open([source], checkpoint)
    expect([frame.files.length, frame.files.reduce((sum, file) => sum + file.additions, 0)]).toEqual([files, additions])
    expect(await trigger(review, [source], checkpoint)).toEqual({ value: changed.value, started: CHECK })
    return frame
  }
  await reads(0, 0, 0)
  const edited = new Date("2026-01-01T00:00:00Z")
  write(root, { "a.txt": "one\nTWO\nthree\n" })
  utimesSync(join(root, "a.txt"), edited, edited)
  await reads(1, 1, 1)
  // The same size and the same modification time.
  write(root, { "a.txt": "ONE\nTWO\nthree\n" })
  utimesSync(join(root, "a.txt"), edited, edited)
  await reads(1, 2, 2)
  write(root, { "new file.txt": "x\ny\n" })
  await reads(2, 4, 2)
  rmSync(join(root, "gone.txt"))
  await reads(3, 4, 3)
  // Scratch eviction removes the private repository and the index that it keeps.
  rmSync(resolveSessionDir(sessionId, review.stateDir), { recursive: true })
  git(root, ["add", "a.txt"])
  await reads(3, 4, 3)
  const head = commit(root, "Mine")
  // A commit that no observer recorded is not the session's own.
  await trigger(review, [source], checkpoint).then(({ value, started }) => {
    expect(value).toEqual({ files: 0, additions: 0, deletions: 0 })
    expect(started.length).toBeGreaterThan(CHECK.length)
  })
  source = { ...source, head, commits: [head] }
  const frame = await reads(3, 4, 3)
  const finish = await frame.finish()
  checkpoint = finished(empty, finish)
  await reads(0, 0, 0)
  write(root, { "b.txt": "B\n" })
  await reads(1, 1, 1)
  // The edit is in the same checkout, whatever branch it is on.
  git(root, ["switch", "-q", "-c", "elsewhere"])
  expect((await trigger(review, [source], checkpoint)).value.files).toBe(1)
  git(root, ["switch", "-q", "main"])
  // A merge takes nothing from the checkout. Git's own merge also writes files, so only the one that says so changes here.
  git(root, ["rm", "-q", "-f", "b.txt"])
  await reads(1, 0, 1)
  writeFileSync(join(root, ".git", "MERGE_HEAD"), `${source.upstream}\n`)
  await reads(0, 0, 0)
})

test("a session without a live checkout starts no process while nothing changed", async () => {
  const root = repository()
  using review = live(root)
  const head = commit(root, "Mine", { "a.txt": "mine\n" })
  const published = { ...review.source, head, commits: [head], published: true }
  const first = await trigger(review, [published])
  expect(first).toMatchObject({ value: { files: 1, additions: 1, deletions: 3 } })
  write(root, { "a.txt": "later\n" })
  expect(await trigger(review, [published])).toEqual({ value: first.value, started: [] })
})

test("an edit while the files are read is noticed by the next trigger", async () => {
  const root = repository()
  using review = live(root)
  write(root, { "a.txt": "1\ntwo\nthree\n" })
  await trigger(review, [review.source])
  for (const [step, text] of [["update-index", "1\n2\n3\n"], ["write-tree", "0\n2\n3\n"], ["diff-tree", "0\n0\n3\n"]] as const) {
    write(root, { "a.txt": `${step}\n` })
    review.hook.before = started => { if (started === step) write(root, { "a.txt": text }) }
    await trigger(review, [review.source])
    delete review.hook.before
    const next = await trigger(review, [review.source])
    expect(next.started.length).toBeGreaterThan(CHECK.length)
    expect(next.value.additions).toBe((await review.open()).file("a.txt").additions)
  }
})

test("a file whose last change can share its time with a next one is read again", async () => {
  const root = repository()
  using review = live(root)
  let behind = 0
  const totals = createGitTotals(review.options, () => Date.now() - behind)
  write(root, { "a.txt": "edited\n" })
  behind = 60_000
  await trigger(review, [review.source], empty, totals)
  expect((await trigger(review, [review.source], empty, totals)).started.length).toBeGreaterThan(CHECK.length)
  behind = -60_000
  await trigger(review, [review.source], empty, totals)
  expect((await trigger(review, [review.source], empty, totals)).started).toEqual(CHECK)
})

test("readings of two states at once never share a tree, also while the kept index changes", async () => {
  const root = repository({ "a.txt": "a\n", "b.txt": "b\n" })
  using review = live(root)
  const first = review.source
  write(root, { "a.txt": "A\n" })
  await trigger(review, [first])
  const head = commit(root, "Mine")
  write(root, { "b.txt": "B\n" })
  const second = { ...first, head, commits: [head] }
  const fresh = () => review.restarted()(sessionId, [second], empty, signal)
  const answers = await Promise.all([fresh(), fresh(), fresh(), fresh()])
  for (const answer of answers) expect(answer).toEqual({ ok: true, value: { files: 2, additions: 2, deletions: 2 } })
})

/** Publishes one commit of the session after one commit of another author, `count` times. */
function alternate(root: string, source: ReviewSource, count: number): ReviewSource[] {
  return Array.from({ length: count }, (_, i) => {
    const upstream = commit(root, "Theirs", { "theirs.txt": `${i}\n` })
    const head = commit(root, "Mine", { [`mine/${i % 3}.txt`]: `${i}\n` })
    return { ...source, id: `main:${upstream}`, upstream, head, commits: [head], published: true }
  })
}

test("a first reading starts as many processes for many publications between other commits as for a few", async () => {
  const [few, many] = await Promise.all([3, 30].map(async count => {
    const root = repository()
    using review = live(root)
    return trigger(review, alternate(root, review.source, count))
  }))
  expect(few!.value).toEqual({ files: 3, additions: 3, deletions: 0 })
  expect(many).toEqual(few!)
})

/** How a push of the session reaches the line that others build on. */
const LANDINGS = {
  "directly": () => undefined,
  "as a squash": (root: string, branch: string) => { git(root, ["merge", "-q", "--squash", branch]); git(root, ["commit", "-qm", "Squashed"]) },
  "as a rebase": (root: string, branch: string) => { git(root, ["cherry-pick", "-x", branch]) },
  "as a merge": (root: string, branch: string) => { git(root, ["merge", "-q", "--no-ff", "--no-edit", branch]) },
}

test.each((["directly", "as a squash", "as a rebase", "as a merge"] as const).flatMap(landing => [true, false].map(again => [landing, again] as const)))(
  "one more push that lands %s costs the same after many pushes as after a few, for the totals and for an open of Review, without a finished review (one file in all pushes: %p)", async (landing, again) => {
  const cost = async (count: number) => {
    const root = repository()
    using review = live(root)
    const push = (i: number): ReviewSource => {
      const files = { [`mine/${1000 + i}.txt`]: "mine\n", ...(again ? { "again.txt": `${i}\n` } : {}) }
      const upstream = commit(root, "Theirs", { "theirs.txt": `${i}\n` })
      const source = { ...review.source, id: `push:${i}`, upstream }
      if (landing === "directly") {
        const head = commit(root, "Mine", files)
        return { ...source, head, commits: [head], published: true }
      }
      git(root, ["switch", "-q", "-c", "session"])
      const head = commit(root, "Mine", files)
      git(root, ["switch", "-q", "main"])
      LANDINGS[landing](root, "session")
      git(root, ["branch", "-qD", "session"])
      return { ...source, head, commits: [head], pushed: true }
    }
    const sources = Array.from({ length: count }, (_, i) => push(1000 + i))
    await trigger(review, sources)
    await review.open(sources)
    review.spent()
    const afterPush = async (read: () => Promise<number>) => {
      sources.push(push(1000 + sources.length))
      review.told()
      const files = await read()
      const work = { started: review.spent(), told: review.told() }
      // A process that knows nothing of the earlier readings finds the same.
      expect(await review.restarted()(sessionId, sources, empty, signal)).toMatchObject({ ok: true, value: { files } })
      expect(files).toBe(sources.length + (again ? 1 : 0))
      review.spent()
      return work
    }
    return {
      totals: await afterPush(async () => {
        const answer = await review.totals(sessionId, sources, empty, signal)
        return answer.ok ? answer.value.files : -1
      }),
      open: await afterPush(async () => (await review.open(sources)).files.length),
    }
  }
  const few = await cost(5)
  expect(await cost(50)).toEqual(few)
})

test("a pushed branch is read again when its work is not on the remote yet, and when it was rewritten after it landed", async () => {
  const root = repository()
  using review = live(root)
  const branch = (name: string, files: { readonly [path: string]: string }): ReviewSource => {
    const upstream = git(root, ["rev-parse", "main"])
    git(root, ["switch", "-q", "-c", name, "main"])
    const head = commit(root, name, files)
    git(root, ["switch", "-q", "main"])
    return { ...review.source, id: name, upstream, head, commits: [head], pushed: true }
  }
  const shown = async (sources: readonly ReviewSource[]) => {
    const frame = await review.open(sources)
    const { value } = await trigger(review, sources)
    expect(value.files).toBe(frame.files.length)
    expect(await review.restarted()(sessionId, sources, empty, signal)).toEqual({ ok: true, value })
    return frame.files.map(file => file.path)
  }
  const [landed, waiting] = [branch("landed", { "landed.txt": "one\n" }), branch("waiting", { "waiting.txt": "one\n" })]
  LANDINGS["as a squash"](root, "landed")
  const at = (id: string): ReviewSource => { const head = commit(root, "Theirs", { "theirs.txt": id }); return { ...review.source, id, upstream: head, head } }
  const first = at("first")
  expect(await shown([landed, waiting, first])).toEqual(["landed.txt", "waiting.txt"])
  LANDINGS["as a squash"](root, "waiting")
  const second = at("second")
  expect(await shown([landed, waiting, first, second])).toEqual(["landed.txt", "waiting.txt"])
  git(root, ["switch", "-q", "landed"])
  const head = commit(root, "More", { "more.txt": "more\n" })
  git(root, ["switch", "-q", "main"])
  expect(await shown([{ ...landed, head, commits: [...landed.commits, head] }, waiting, first, second])).toEqual(["landed.txt", "more.txt", "waiting.txt"])
})

test("work that reached the remote in a commit of another author is still the session's, and an old version of it hides nothing", async () => {
  const root = repository()
  using review = live(root)
  git(root, ["switch", "-q", "-c", "session"])
  const head = commit(root, "Mine", { "mine.txt": "mine\n" })
  const mine = { ...review.source, id: "mine", head, commits: [head], pushed: true }
  git(root, ["switch", "-q", "main"])
  git(root, ["merge", "-q", "--squash", "session"])
  const upstream = commit(root, "Squashed on the remote", { "theirs.txt": "theirs\n" })
  const next = { ...review.source, id: "next", upstream, head: upstream, published: true }
  const shown = async (sources: readonly ReviewSource[]) => {
    const frame = await review.open(sources)
    expect((await trigger(review, sources)).value.files).toBe(frame.files.length)
    return frame.files.map(file => file.path)
  }
  expect(await shown([mine, next])).toEqual(["mine.txt"])
  const later = commit(root, "Mine again", { "mine.txt": "better\n" })
  const sources = [mine, { ...next, head: later, commits: [later] }]
  expect(await shown(sources)).toEqual(["mine.txt"])
  expect((await (await review.open(sources)).patch("mine.txt")).text).toContain("+better")
  git(root, ["branch", "-qD", "session"])
  // Without a push, work that no branch has any more is in other commits.
  expect(await shown([{ ...mine, pushed: false }])).toEqual([])
})

test("commits that two sessions can have made are only in the group of other work", async () => {
  const root = repository()
  using review = live(root)
  const upstream = commit(root, "Mine", { "mine.txt": "mine\n" })
  const head = commit(root, "Anybody", { "anybody.txt": "anybody\n", "mine.txt": "mine\n" })
  const last = commit(root, "Mine too", { "last.txt": "mine\n" })
  const sources = [
    { ...review.source, id: "one", head: upstream, commits: [upstream] },
    { ...review.source, id: "shared:two", upstream, head, commits: [head], shared: true },
    { ...review.source, id: "three", upstream: head, head: last, commits: [last] },
  ]
  const frame = await review.open(sources)
  expect(frame.files.map(file => file.path)).toEqual(["last.txt", "mine.txt"])
  expect(frame.others).toMatchObject([{ path: "anybody.txt", status: "added", additions: 1 }])
  expect((await frame.patch("anybody.txt")).text).toContain("+anybody")
  expect((await trigger(review, sources)).value.files).toBe(2)
  expect((await review.open(sources.slice(1, 2))).others.map(file => file.path)).toEqual(["anybody.txt"])
})

test("files that others also changed are merged together, and a conflict or a file that they moved stays out", async () => {
  const lines = (first: string, last: string) => `${first}\n${"same\n".repeat(8)}${last}\n`
  const names = ["a.txt", "b.txt", "conflict.txt", "moved.txt"]
  const all = (text: string) => Object.fromEntries(names.map(name => [name, text]))
  const read = async (theirs: (root: string) => void) => {
    const root = repository(all(lines("one", "two")))
    using review = live(root)
    const head = commit(root, "Mine", all(lines("mine", "two")))
    theirs(root)
    const upstream = commit(root, "Theirs")
    const sources = [
      { ...review.source, head, commits: [head], published: true },
      { ...review.source, id: `main:${upstream}`, upstream, head: upstream, published: true },
    ]
    return { ...await trigger(review, sources), frame: await review.open(sources) }
  }
  const apart = await read(root => write(root, { "theirs.txt": "theirs\n" }))
  expect(apart.value).toEqual({ files: 4, additions: 4, deletions: 4 })
  const merged = await read(root => {
    write(root, { "a.txt": lines("mine", "theirs"), "b.txt": lines("mine", "theirs"), "conflict.txt": lines("theirs", "two") })
    git(root, ["mv", "moved.txt", "new.txt"])
  })
  expect(merged.value).toEqual({ files: 2, additions: 2, deletions: 2 })
  expect(merged.frame.files.map(file => file.path)).toEqual(["a.txt", "b.txt"])
  expect(merged.frame.warnings).toEqual([])
  expect(merged.frame.others.map(file => file.path)).toEqual(["conflict.txt", "moved.txt"])
  expect((await merged.frame.patch("conflict.txt")).text).toContain("-one\n+theirs\n")
  expect((await merged.frame.patch("a.txt")).text).toContain("-one\n+mine\n")
  const count = (started: readonly string[], name: string) => started.filter(item => item === name).length
  expect([apart, merged].map(({ started }) => count(started, "merge-tree"))).toEqual([0, 1])
})

test("a file that meets a file or a folder of another author stays out, and the other author's file is never counted", async () => {
  const collide = async (theirs: string, mine: string) => {
    const root = repository()
    using review = live(root)
    git(root, ["switch", "-q", "-c", "session"])
    const head = commit(root, "Mine", { [mine]: "mine\n", "apart.txt": "mine\n" })
    git(root, ["switch", "-q", "main"])
    const upstream = commit(root, "Theirs", { [theirs]: "theirs\n" })
    const sources = [
      { ...review.source, head, commits: [head], published: true },
      { ...review.source, id: `main:${upstream}`, upstream, head: upstream },
    ]
    const frame = await review.open(sources)
    return { files: frame.files.map(file => file.path), others: frame.others.map(file => file.path), totals: (await trigger(review, sources)).value }
  }
  const apart = { files: ["apart.txt"], others: [], totals: { files: 1, additions: 1, deletions: 0 } }
  expect(await collide("x", "x/y")).toEqual(apart)
  expect(await collide("x/y", "x")).toEqual(apart)
})

test("a file that takes the place of a folder stays out while a file of that folder cannot be separated", async () => {
  const root = repository({ "a/x": "base\n", "b.txt": "b\n" })
  using review = live(root)
  git(root, ["switch", "-q", "-c", "session"])
  git(root, ["rm", "-rq", "a"])
  const head = commit(root, "Mine", { a: "mine\n", "b.txt": "mine\n" })
  git(root, ["switch", "-q", "main"])
  const upstream = commit(root, "Theirs", { "a/x": "theirs\n" })
  const sources = [
    { ...review.source, head, commits: [head], published: true },
    { ...review.source, id: `main:${upstream}`, upstream, head: upstream },
  ]
  const frame = await review.open(sources)
  expect(frame.files.map(file => file.path)).toEqual(["b.txt"])
  expect(frame.others.map(file => file.path)).toEqual(["a/x"])
})

test("the commits of others between the session's own are not read", async () => {
  const root = repository()
  using review = live(root)
  const blob = git(root, ["rev-parse", "HEAD:a.txt"])
  const onMain = (changes: string, from = "") => `commit refs/heads/main\ncommitter Ann <ann@example.com> 1700000000 +0000\ndata 0\n${from}${changes}\n`
  const others = Array.from({ length: 400_000 }, (_, i) => `M 100644 ${blob} folder/${i % 1000}/${"long".repeat(20)}/${i}\n`).join("")
  git(root, ["fast-import", "--quiet"], onMain(others, `from ${review.source.head}\n`) + onMain(`M 100644 ${blob} mine.txt\n`) + onMain("D folder\n") + onMain(`M 100644 ${blob} other.txt\n`))
  const [last, removed, mine, added] = ["main", "main~1", "main~2", "main~3"].map(name => git(root, ["rev-parse", name]))
  const reading = await trigger(review, [
    { ...review.source, published: true },
    { ...review.source, id: "main:mine", upstream: added!, head: mine!, commits: [mine!], published: true },
    { ...review.source, id: "main:last", upstream: removed!, head: last!, commits: [last!], published: true },
  ])
  expect(reading.value).toEqual({ files: 2, additions: 6, deletions: 0 })
})
test("two processes that read one session never use each other's files", async () => {
  const root = repository({ "a.txt": "a\n", "b.txt": "b\n" })
  using review = live(root)
  write(root, { "a.txt": "A\n" })
  await trigger(review, [review.source])
  const folders = [...new Bun.Glob("**/kept-index").scanSync({ cwd: review.stateDir, absolute: true })]
  expect(folders).toHaveLength(1)
  const script = join(temporaryDirectory("review-process-"), "other.ts")
  const code = new URL("../../../../../src/orchestration/modules/review/git/", import.meta.url).pathname
  await Bun.write(script, `
    import { createGitTotals } from ${JSON.stringify(`${code}totals.ts`)}
    import { ownedCommandRunner } from ${JSON.stringify(new URL("../../../../../src/infra/owned-command.ts", import.meta.url).pathname)}
    import { unguardedSpawnOwned } from ${JSON.stringify(new URL("../../../../helpers/real-process-fixture.ts", import.meta.url).pathname)}
    const options = { stateDir: ${JSON.stringify(review.stateDir)}, reader: {}, writer: {}, sameGeneration: async () => true, memory: new Map(), command: ownedCommandRunner({ spawnOwned: unguardedSpawnOwned() }) }
    const result = await createGitTotals(options)("${sessionId}", [${JSON.stringify(review.source)}], { checkpoint: null, reviewed: [], points: new Map() }, new AbortController().signal)
    if (!result.ok) throw new Error(result.error)
    process.exit(0)
  `)
  const before = await Bun.file(folders[0]!).bytes()
  const other = Bun.spawnSync([process.execPath, script], { cwd: join(code, "../../../../.."), windowsHide: true })
  expect(other.stderr.toString()).toBe("")
  expect(await Bun.file(folders[0]!).bytes()).toEqual(before)
  expect([...new Bun.Glob("**/kept-index").scanSync({ cwd: review.stateDir })]).toHaveLength(2)
})

test("a repository that Git cannot read for a moment keeps its last numbers, and one that is gone is left out", async () => {
  const [one, two] = [repository(), repository()]
  using review = live(one)
  const second = { ...review.source, id: "second", repositoryId: "second", checkout: two, commonDir: join(two, ".git"), upstream: git(two, ["rev-parse", "HEAD"]), head: git(two, ["rev-parse", "HEAD"]) }
  write(one, { "a.txt": "mine\n" })
  write(two, { "a.txt": "mine\n", "b.txt": "mine\n" })
  const sources = [review.source, second]
  expect((await trigger(review, sources)).value).toEqual({ files: 3, additions: 3, deletions: 6 })
  write(two, { "b.txt": "more\nlines\n" })
  // The index of the second checkout cannot be read for now.
  const index = join(two, ".git", "index")
  const good = await Bun.file(index).bytes()
  writeFileSync(index, "broken")
  expect((await trigger(review, sources)).value).toEqual({ files: 3, additions: 3, deletions: 6 })
  writeFileSync(index, good)
  expect((await trigger(review, sources)).value).toEqual({ files: 3, additions: 4, deletions: 6 })
  rmSync(two, { recursive: true })
  expect((await trigger(review, sources)).value).toEqual({ files: 1, additions: 1, deletions: 3 })
})

test("a submodule at another commit is read once, and again when it moves", async () => {
  const library = repository({ "lib.txt": "lib\n" })
  const root = repository()
  git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib"])
  commit(root, "Library")
  using review = live(root)
  const lib = join(root, "lib")
  git(lib, ["config", "user.name", "Ann"])
  const move = (title: string) => commit(lib, title)
  move("One")
  const first = await trigger(review, [review.source])
  expect(first.value).toEqual({ files: 1, additions: 1, deletions: 1 })
  expect(await trigger(review, [review.source])).toEqual({ value: first.value, started: CHECK })
  git(lib, ["pack-refs", "--all"])
  expect((await trigger(review, [review.source])).started).toEqual(CHECK)
  move("Two")
  expect((await trigger(review, [review.source])).started.length).toBeGreaterThan(CHECK.length)
  git(lib, ["switch", "-q", "--detach"])
  move("Three")
  expect((await trigger(review, [review.source])).started.length).toBeGreaterThan(CHECK.length)
  expect((await trigger(review, [review.source])).started).toEqual(CHECK)
})

test("a file with a time in the future costs no more than another one", async () => {
  const root = repository()
  using review = live(root)
  write(root, { "a.txt": "mine\n" })
  const future = new Date(Date.now() + 365 * 86_400_000)
  utimesSync(join(root, "a.txt"), future, future)
  await trigger(review, [review.source])
  expect((await trigger(review, [review.source])).started).toEqual(CHECK)
})

test("the private copies of a file that is written again and again stay bounded, and an open review keeps its own", async () => {
  const root = repository()
  using review = live(root)
  const size = 6 * 1024 * 1024
  // Random lines, which Git cannot make smaller than three quarters.
  const rewrite = () => writeFileSync(join(root, "a.txt"), Array.from({ length: size / 65_536 }, () => `${crypto.getRandomValues(Buffer.alloc(49_152)).toString("base64")}\n`).join(""))
  const held = () => [...new Bun.Glob("**/*").scanSync({ cwd: review.stateDir, absolute: true })].reduce((sum, path) => sum + Bun.file(path).size, 0)
  rewrite()
  const frame = await review.open()
  const shown = await frame.patch("a.txt")
  let most = 0
  for (let i = 1; i < 30; i++) {
    rewrite()
    await trigger(review, [review.source])
    most = Math.max(most, held())
  }
  // One repository that the open review holds, and the one in use.
  expect(most).toBeLessThan(2 * (64 * 1024 * 1024 + 2 * size))
  expect(await frame.patch("a.txt")).toEqual(shown)
  await review.frames.dispose()
  expect(held()).toBeLessThan(64 * 1024 * 1024 + 2 * size)
})

test("a file that the session removed stays out when others put a folder in its place, whatever else the session did there", async () => {
  const root = repository({ d: "old\n" })
  using review = live(root)
  const published = { ...review.source, published: true }
  git(root, ["rm", "-q", "d"])
  const removed = commit(root, "Mine")
  const added = commit(root, "Mine too", { "d/x": "mine\n" })
  git(root, ["rm", "-q", "d/x"])
  const upstream = commit(root, "Theirs", { "d/x/z": "theirs\n" })
  const head = commit(root, "Mine again", { "apart.txt": "mine\n" })
  const sources = [
    { ...published, head: removed, commits: [removed] },
    { ...published, id: "main:added", upstream: removed, head: added, commits: [added] },
    { ...published, id: "main:last", upstream, head, commits: [head] },
  ]
  expect((await review.open(sources)).files.map(file => file.path)).toEqual(["apart.txt"])
  expect((await trigger(review, sources)).value).toEqual({ files: 1, additions: 1, deletions: 0 })
})

test("a long history neither blocks the process nor stays in memory", async () => {
  const facts = async (publications: number, apart: number) => {
    const root = repository()
    using review = live(root)
    const blob = git(root, ["rev-parse", "HEAD:a.txt"])
    const count = publications * apart
    const commits = Array.from({ length: count }, (_, i) =>
      `commit refs/heads/main\ncommitter Ann <ann@example.com> 1700000000 +0000\ndata 0\n${i ? "" : `from ${review.source.head}\n`}M 100644 ${blob} ${i % apart === apart - 1 ? "mine" : "theirs"}/${i % 7}.txt\n\n`)
    git(root, ["fast-import", "--quiet"], commits.join(""))
    git(root, ["reset", "-q", "--hard"])
    const ids = [review.source.head, ...git(root, ["rev-list", "--reverse", "HEAD", `^${review.source.head}`]).split("\n")]
    const sources: ReviewSource[] = Array.from({ length: publications }, (_, i) => {
      const [upstream = "", head = ""] = ids.slice((i + 1) * apart - 1)
      return { ...review.source, id: `main:${i}`, upstream, head, commits: [head], published: true }
    })
    let last = performance.now()
    let longest = 0
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - last)
      last = performance.now()
    }, 1)
    const { learned, release } = await reviewTrees(review.options, { sources, scope: "all", finished: null, reviewed: [], point: undefined, checkouts: new Map() }, signal)
    clearInterval(beat)
    await release()
    return { longest, kept: serialize(learned).byteLength }
  }
  const [short, long] = [await facts(400, 2), await facts(400, 50)]
  // 19,200 more commits add nothing that the next reading must hold.
  expect(long.kept).toBeLessThan(short.kept * 1.1)
  // The walk gives way after some milliseconds. The rest is room for a busy machine.
  expect(long.longest).toBeLessThan(250)
})

test("a finished review needs no process to be read by the next process of the service", async () => {
  const root = repository()
  using review = live(root)
  write(root, { "a.txt": "mine\n" })
  const finish = await (await review.open()).finish()
  const checkpoint = finished(empty, finish)
  await review.frames.dispose()
  // The next process has its own private repository, and only the objects of finished reviews stay.
  for (const head of new Bun.Glob("**/HEAD").scanSync({ cwd: review.stateDir, absolute: true })) rmSync(join(head, ".."), { recursive: true })
  const next = await trigger(review, [review.source], checkpoint)
  expect(next.value).toEqual({ files: 0, additions: 0, deletions: 0 })
  expect(next.started).not.toContain("index-pack")
})
