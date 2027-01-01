import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { resolveSessionDir } from "../../../../../src/infra/platform/files/paths.js"
import { ownedCommandRunner } from "../../../../../src/infra/owned-command.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import type { ReviewSource } from "../../../../../src/orchestration/modules/review/ownership.js"
import { parsePatch } from "../../../../../src/protocol/git/diff/patch.js"
import { checkoutGeneration, sameGeneration } from "../../../../../src/orchestration/modules/review/generation.js"
import { createReviewFrames } from "../../../../../src/orchestration/modules/review/git/frames.js"
import { NEW_FOLDER_FILES } from "../../../../../src/orchestration/modules/review/git/new-folders.js"
import { createGitReads, PATCH_MAX_BYTES, type ReviewRange } from "../../../../../src/orchestration/modules/review/git/git-reads.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { descendantProcesses, unguardedSpawnOwned } from "../../../../helpers/real-process-fixture.js"

setDefaultTimeout(60_000)

const temporaryDirectory = temporaryDirectories()
const reads = createGitReads(ownedCommandRunner({ spawnOwned: unguardedSpawnOwned() }))

const { signal } = new AbortController()

const PERSON = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Ann", GIT_AUTHOR_EMAIL: "ann@example.com", GIT_COMMITTER_NAME: "Ann", GIT_COMMITTER_EMAIL: "ann@example.com" }

function git(cwd: string, args: readonly string[], input = ""): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...PERSON }, stdin: Buffer.from(input), windowsHide: true })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

function write(root: string, files: { readonly [path: string]: string }): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

function commit(root: string, title: string, files: { readonly [path: string]: string } = {}): string {
  write(root, files)
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "--allow-empty", "-m", title])
  return git(root, ["rev-parse", "HEAD"])
}

function repository(files: { readonly [path: string]: string } = { "a.txt": "one\ntwo\nthree\n" }): string {
  const root = realpathSync(temporaryDirectory("flywheel-review-git-"))
  git(root, ["init", "-q", "-b", "main"])
  commit(root, "Base", files)
  return root
}

/** Sets variables of this process, which the reads inherit, for one case. */
function environment(values: { readonly [name: string]: string }): Disposable {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, values)
  return {
    [Symbol.dispose]() {
      for (const [name, old] of before) {
        if (old === undefined) Reflect.deleteProperty(process.env, name)
        else process.env[name] = old
      }
    },
  }
}

const sessionId = "chat"
const repositoryId = "repo"
const empty = { checkpoint: null, reviewed: [] }
function live(root: string) {
  const stateDir = projectStateDir(temporaryDirectory("review-state-"))
  const writer = createRuntimeEventStore(join(stateDir, "history.sqlite"))
  const run = ownedCommandRunner({ spawnOwned: unguardedSpawnOwned() })
  let calls = 0
  const frames = createReviewFrames({
    stateDir, writer, reader: asAsyncEventReadSurface(writer), sameGeneration: async () => true,
    command: (...args) => { calls++; return run(...args) },
  })
  const base = git(root, ["rev-parse", "HEAD"])
  const source = {
    id: "main", repositoryId, checkout: root, commonDir: join(root, ".git"), branch: "main",
    ownerSessionId: sessionId, actorSessionId: sessionId, label: "Files", start: base, upstream: base, head: base, commits: [], published: false,
  }
  async function open(sources: readonly ReviewSource[] = [source], checkpoint: Parameters<typeof frames.open>[2] = empty) {
    calls = 0
    const result = await frames.open(sessionId, sources, checkpoint, undefined, signal)
    if (!result.ok) throw new Error(result.error)
    const { snapshot, repositories, warnings, outdated } = result.value
    const listing = repositories[0]!
    const request = { sessionId, snapshot, repositoryId, requestId: "read" }
    const file = (path: string) => {
      const found = listing.files.find(item => item.path === path)
      if (!found) throw new Error(`Missing ${path}`)
      return found
    }
    return {
      ...listing, warnings, outdated, calls, request, file,
      async patch(path: string, whole = false) {
        const answer = await frames.patch({ ...request, fileId: file(path).id, whole }, signal)
        if (!answer.ok) throw new Error(answer.error)
        return answer.value
      },
      finish(paths = listing.files.map(item => item.path)) {
        const selected = paths.map(path => ({ repositoryId, fileId: file(path).id, version: file(path).version }))
        return frames.finish({ sessionId, snapshot, checkpoint: checkpoint.checkpoint, files: selected }, signal)
      },
    }
  }
  return { frames, source, open, stateDir, [Symbol.dispose]: () => writer.close() }
}

describe("immutable session frames", () => {
  test("only a missing quote is outdated, even with collapsed context and an empty Since frame", async () => {
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`)
    const root = repository({ "a.txt": lines.join("\n") })
    using review = live(root)
    write(root, { "a.txt": lines.with(21, "changed").join("\n"), new: "also here\n" })
    const first = await review.open()
    const comments = []
    for (const [path, line] of [["a.txt", 7], ["new", 1]] as const) {
      const result = await review.frames.anchor(sessionId, { ...first.request, kind: "add", id: path, body: "Check",
        fileId: first.file(path).id, side: "new", line, endLine: line }, signal)
      if (!result.ok) throw new Error(result.error)
      comments.push({ id: path, repositoryId, anchor: result.value })
    }
    expect((await review.open(undefined, { ...empty, comments })).outdated).toEqual([])
    const finish = await first.finish()
    if (!finish.ok) throw new Error(finish.error)
    const checkpoint = { checkpoint: 1, reviewed: finish.value.files, comments }
    expect(await review.open(undefined, checkpoint)).toMatchObject({ files: [], outdated: [] })
    write(root, { "a.txt": ["moved", ...lines].join("\n"), new: "not also here\n" })
    expect((await review.open(undefined, checkpoint)).outdated).toEqual(["new"])
    rmSync(join(root, "new"))
    expect((await review.open(undefined, checkpoint)).outdated).toEqual(["new"])
  })
  test("a paused merge excludes incoming edits but keeps independent dirty files", async () => {
    const root = repository()
    using review = live(root)
    git(root, ["checkout", "-qb", "incoming"])
    commit(root, "Outside", { "other.txt": "not ours\n" })
    git(root, ["checkout", "-q", "main"])
    git(root, ["merge", "--no-commit", "--no-ff", "incoming"])
    write(root, { "ours.txt": "ours\n" })
    const frame = await review.open()
    expect(frame.files.map(item => item.path)).toEqual(["ours.txt"])
    expect(frame.warnings.length).toBeGreaterThan(0)
    expect(await frame.finish()).toMatchObject({ ok: true, value: { files: [{ path: "ours.txt" }] } })
  })

  test("a staged deletion does not read the ignored replacement", async () => {
    const root = repository()
    using review = live(root)
    git(root, ["rm", "--cached", "a.txt"])
    write(root, { ".gitignore": "a.txt\n", "a.txt": "private\n" })
    const frame = await review.open()
    expect(frame.file("a.txt").status).toBe("deleted")
    expect((await frame.patch("a.txt")).text).not.toContain("private")
    expect(await frame.finish(["a.txt"])).toMatchObject({ ok: true, value: { files: [{ version: "deleted" }] } })
    rmSync(join(root, ".gitignore"))
    expect((await (await review.open()).patch("a.txt")).text).toContain("+private")
  })

  test("Finish requires both sides of a file and directory collision", async () => {
    const root = repository()
    using review = live(root)
    rmSync(join(root, "a.txt"))
    write(root, { "a.txt/new": "new\n" })
    const frame = await review.open()
    expect(await frame.finish(["a.txt/new"])).toMatchObject({ ok: false, error: expect.stringContaining("a.txt") })
    expect(await frame.finish(["a.txt"])).toMatchObject({ ok: false, error: expect.stringContaining("a.txt/new") })
    expect(await frame.finish()).toMatchObject({ ok: true, value: { files: [{ path: "a.txt" }, { path: "a.txt/new" }] } })
  })

  test.skipIf(process.platform === "win32")("a type change has both sides in one patch and accepts a new-side comment", async () => {
    const root = repository()
    using review = live(root)
    rmSync(join(root, "a.txt"))
    symlinkSync("target", join(root, "a.txt"))
    const frame = await review.open()
    const patch = parsePatch((await frame.patch("a.txt")).text)
    expect(patch.old).toEqual(["one", "two", "three"])
    expect(patch.new).toEqual(["target"])
    expect(await review.frames.anchor(sessionId, { ...frame.request, kind: "add", id: "draft", body: "comment",
      fileId: frame.file("a.txt").id, side: "new", line: 1, endLine: 1 }, signal)).toMatchObject({ ok: true, value: { quote: ["target"] } })
  })

  test("a reviewed staged blob outlives pruning and scratch eviction", async () => {
    const root = repository()
    using review = live(root)
    write(root, { "a.txt": "staged\n" })
    git(root, ["add", "a.txt"])
    const saved = await (await review.open()).finish()
    if (!saved.ok) throw new Error(saved.error)
    const reviewed = saved.value.files.map(file => ({ ...file, pack: saved.value.packs[0] }))
    write(root, { "a.txt": "later\n" })
    git(root, ["add", "a.txt"])
    git(root, ["prune", "--expire=now"])
    rmSync(resolveSessionDir(sessionId, review.stateDir), { recursive: true })
    const next = await review.open(undefined, { checkpoint: 1, reviewed })
    expect((await next.patch("a.txt")).text).toContain("-staged\n+later")
  })

  test("refresh work does not grow with settled publications", async () => {
    const root = repository()
    using review = live(root)
    const sources: ReviewSource[] = []
    let upstream = review.source.head
    for (let i = 0; i < 8; i++) {
      const head = commit(root, "Publish", { "a.txt": `${i}\n` })
      sources.push({ ...review.source, id: String(i), upstream, head, commits: [head], published: true })
      upstream = head
    }
    const cost = async (count: number) => {
      const group = sources.slice(0, count)
      await review.open(group)
      const next = await review.open(group)
      expect(next.files.map(file => file.path)).toEqual(["a.txt"])
      return next.calls
    }
    expect(await cost(8)).toBeLessThanOrEqual(await cost(2))
  })

  test("over 200 settled sources do not exhaust the live checkout limit", async () => {
    const root = repository()
    using review = live(root)
    const stream = Array.from({ length: 201 }, (_, at) => `commit refs/heads/main\ncommitter Ann <ann@example.com> ${1_700_000_000 + at} +0000\ndata 2\nc\n${at === 0 ? "from refs/heads/main^0\n" : ""}\n`).join("")
    git(root, ["fast-import", "--quiet"], stream)
    const sources = git(root, ["rev-list", "--parents", "HEAD", `^${review.source.head}`]).split("\n").toReversed().map(row => {
      const [head, upstream] = row.split(" ")
      if (!head || !upstream) throw new Error(row)
      return { ...review.source, id: head, upstream, head, commits: [head], published: true }
    })
    expect(sources.length).toBeGreaterThan(200)
    expect((await review.open(sources)).warnings).toEqual([])
  })

  test("only the checkout with the displayed file version can open it", async () => {
    const root = repository({ parent: "old\n", child: "old\n" })
    using review = live(root)
    const checkout = join(temporaryDirectory("parallel-"), "child")
    git(root, ["worktree", "add", "-b", "child", checkout])
    write(root, { parent: "new\n" })
    write(checkout, { child: "new\n" })
    const sources = [review.source, { ...review.source, id: "child", checkout, branch: "child" }]
    const frame = await review.open(sources)
    expect(frame.file("parent")).toMatchObject({ editorDirectory: root })
    expect(frame.file("child")).toMatchObject({ editorDirectory: checkout })
    expect((await review.open(sources)).calls).toBeLessThan(frame.calls)
    rmSync(resolveSessionDir(sessionId, review.stateDir), { recursive: true })
    expect((await review.open(sources)).files).toEqual(frame.files)
  })
  test("finish records only admitted dirty versions, including both sides of a rename, across refresh and cleanup", async () => {
    const root = repository({ "first.txt": "from\n", "a.txt": "one\n", ".gitignore": "ignored\n" })
    const base = git(root, ["rev-parse", "HEAD"])
    const checkout = join(realpathSync(temporaryDirectory("review-link-")), "checkout")
    const branch = "session"
    const commonDir = join(root, ".git")
    git(root, ["worktree", "add", "-b", branch, checkout])
    const source = {
      id: await checkoutGeneration(checkout, commonDir), repositoryId, checkout, commonDir, branch,
      ownerSessionId: sessionId, actorSessionId: "child", label: "Files", start: base, upstream: base, head: base, commits: [], published: false,
    }
    git(checkout, ["mv", "first.txt", "last.txt"])
    write(checkout, { "a.txt": "staged\n", ignored: "no\n" })
    git(checkout, ["add", "a.txt"])
    const staged = git(checkout, ["write-tree"])
    git(checkout, ["config", "core.autocrlf", "true"])
    write(checkout, { "a.txt": "displayed\r\n" })
    for (let i = 0; i < NEW_FOLDER_FILES; i++) write(checkout, { [`generated/${i}`]: `${i}\n` })
    const command = ownedCommandRunner({ spawnOwned: unguardedSpawnOwned() })
    await using cleanup = new AsyncDisposableStack()
    const stateDir = projectStateDir(temporaryDirectory("review-state-"))
    const writer = createRuntimeEventStore(join(stateDir, "history.sqlite"))
    cleanup.defer(() => writer.close())
    const options = { stateDir, command, sameGeneration, writer, reader: asAsyncEventReadSurface(writer) }
    const frames = createReviewFrames(options)
    const gone = { ...source, published: true, head: "f".repeat(base.length) }
    expect(await frames.open(sessionId, [gone], { checkpoint: null, reviewed: [] }, undefined, signal))
      .toMatchObject({ ok: false, kind: "revision-gone" })
    const first = await frames.open(sessionId, [source], { checkpoint: null, reviewed: [] }, undefined, signal)
    if (!first.ok) throw new Error(first.error)
    const { snapshot, repositories } = first.value
    const listing = repositories[0]!
    expect(listing.files.map(file => file.path)).toEqual(["a.txt", "last.txt"])
    expect(listing.folders).toMatchObject([{ path: "generated", files: NEW_FOLDER_FILES }])
    expect(git(checkout, ["write-tree"])).toBe(staged)
    const request = { sessionId, snapshot, repositoryId, requestId: "read" }
    const patchRequest = { ...request, fileId: listing.files[0]!.id }
    const displayed = listing.files.map(file => ({ repositoryId, fileId: file.id, version: file.version }))
    const finish = { sessionId, snapshot, checkpoint: null, files: displayed }
    expect((await frames.finish({ ...finish, files: [{ ...displayed[0]!, version: "wrong" }] }, signal)).ok).toBe(false)
    expect((await frames.finish({ ...finish, checkpoint: 1 }, signal)).ok).toBe(false)
    expect((await frames.patch({ ...patchRequest, sessionId: "other" }, signal)).ok).toBe(false)
    expect((await frames.patch({ ...patchRequest, repositoryId: "other" }, signal)).ok).toBe(false)
    const result = await frames.finish(finish, signal)
    if (!result.ok) throw new Error(result.error)
    const reviewed = result.value.files.map(file => ({ ...file, pack: result.value.packs[0] }))
    write(checkout, { "a.txt": "newer\r\n" })
    const folder = await frames.folder({ ...request, folderId: listing.folders[0]!.id }, signal)
    if (!folder.ok) throw new Error(folder.error)
    expect(folder.value.files).toHaveLength(NEW_FOLDER_FILES)
    expect(await frames.anchor(sessionId, {
      ...patchRequest, kind: "add", id: "draft", body: "comment", line: 1, endLine: 1, side: "new",
    }, signal)).toMatchObject({ ok: true, value: { path: "a.txt", quote: ["displayed"] } })
    rmSync(resolveSessionDir(sessionId, stateDir), { recursive: true })
    const fresh = createReviewFrames(options)
    const prior = await fresh.open(sessionId, [source],
      { checkpoint: 1, reviewed }, undefined, signal)
    if (!prior.ok) throw new Error(prior.error)
    const reversal = await fresh.patch({ ...patchRequest, snapshot: prior.value.snapshot }, signal)
    expect(reversal).toMatchObject({ ok: true, value: { text: expect.stringContaining("-displayed\n+newer") } })
    write(checkout, { "a.txt": "displayed\r\n" })
    const head = commit(checkout, "Keep the displayed version")
    git(root, ["worktree", "remove", checkout])
    const reopened = await createReviewFrames(options).open(sessionId, [{ ...source, head, published: true, commits: [head] }],
      { checkpoint: 1, reviewed }, undefined, signal)
    expect(reopened).toMatchObject({ ok: true, value: { scope: "since", repositories: [{ files: [], folders: [{ path: "generated" }] }] } })
  })
})

function trees(root: string) {
  return { from: git(root, ["mktree"]), to: git(root, ["rev-parse", "HEAD^{tree}"]) }
}

test("a tree outside a repository and a removed repository are refused", async () => {
  const root = repository()
  const range = trees(root)
  const outside = temporaryDirectory("flywheel-review-none-")
  const refused = { ok: false, refusal: { kind: "not-a-repository" } } as const
  expect(await reads.files(outside, range, signal)).toEqual(refused)
  rmSync(root, { recursive: true })
  expect(await reads.files(root, range, signal)).toEqual(refused)
})

test("Git refuses missing content with the reason, not with a warning before it", async () => {
  const root = repository()
  const lost = git(root, ["rev-parse", "HEAD:a.txt"])
  rmSync(join(root, "a.txt"))
  rmSync(join(root, ".git", "objects", lost.slice(0, 2), lost.slice(2)))
  expect(await reads.files(root, trees(root), signal)).toMatchObject({ ok: false, refusal: { kind: "failed", detail: expect.stringContaining(lost) } })
})

describe("the changed files and patches", () => {
  test("a pair of exact trees excludes changes already in the first tree", async () => {
    const root = repository()
    const from = git(root, ["rev-parse", "HEAD^{tree}"])
    commit(root, "Change", { "b.txt": "new\n" })
    const to = git(root, ["rev-parse", "HEAD^{tree}"])
    const range: ReviewRange = { from, to }
    expect(await reads.files(root, range, signal)).toMatchObject({ ok: true, value: { files: [{ path: "b.txt" }] } })
    expect(await reads.patch(root, range, { path: "a.txt", status: "modified" }, signal)).toEqual({ ok: true, value: { text: "", cut: false } })
  })

  test("a staged, an unstaged, and an untracked file appear together", async () => {
    const root = repository({ "staged.txt": "one\n", "unstaged.txt": "one\n" })
    write(root, { "staged.txt": "two\n" })
    git(root, ["add", "staged.txt"])
    write(root, { "unstaged.txt": "one\ntwo\n", "untracked é.txt": "fresh\nlast" })
    using review = live(root)
    const frame = await review.open()
    expect(frame).toMatchObject({
      files: [
        { path: "staged.txt", status: "modified", additions: 1, deletions: 1, binary: false },
        { path: "unstaged.txt", status: "modified", additions: 1, deletions: 0, binary: false },
        { path: "untracked é.txt", status: "added", additions: 2, deletions: 0, binary: false },
      ],
      folders: [], cut: false,
    })
    expect((await frame.patch("staged.txt")).text).toContain("\n-one\n+two\n")
    expect((await frame.patch("untracked é.txt")).text).toContain("\n+fresh\n+last\n")
  })

  test("a rename, with whole-file context on demand", async () => {
    const root = repository({ old: Array.from({ length: 20 }, (_, at) => "line " + at + "\n").join("") })
    using review = live(root)
    git(root, ["mv", "old", "new"])
    write(root, { new: "first\n" + await Bun.file(join(root, "new")).text() })
    const frame = await review.open()
    expect(frame.file("new")).toMatchObject({ previous: "old", status: "renamed", additions: 1, deletions: 0 })
    expect((await frame.patch("new")).text).not.toContain("line 19")
    expect((await frame.patch("new", true)).text).toContain("\n line 19\n")
  })

  test("a patch over 1 MiB is cut at a line and says so", async () => {
    const root = repository()
    const line = `${"é".repeat(50)}\n`
    write(root, { "a.txt": line.repeat(12_000), "untracked.txt": line.repeat(12_000) })
    using review = live(root)
    const frame = await review.open()
    for (const path of ["a.txt", "untracked.txt"]) {
      const { text, cut } = await frame.patch(path)
      expect(cut).toBe(true)
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PATCH_MAX_BYTES)
      expect(text.endsWith(`\n+${line}`)).toBe(true)
    }
  })

  test("a tree id that could be a Git option is refused", async () => {
    const root = repository()
    const revision = "--output=x"
    expect(await reads.files(root, { ...trees(root), from: revision }, signal)).toEqual({ ok: false, refusal: { kind: "revision-gone", revision } })
  })

  test("a patch for a path outside the repository is refused", async () => {
    const root = repository()
    writeFileSync(join(root, "..", "review-outside.txt"), "secret\n")
    try {
      for (const status of ["added", "modified"] as const) {
        expect(await reads.patch(root, trees(root), { path: "../review-outside.txt", status }, signal)).toMatchObject({ ok: false, refusal: { kind: "failed" } })
      }
    } finally {
      rmSync(join(root, "..", "review-outside.txt"))
    }
  })

  test("a file that has a new time or an undone staged change, and its old content, is no change", async () => {
    const root = repository({ "a.txt": "one\n", "a.bin": "a\0b", "undone.txt": "one\n" })
    write(root, { "undone.txt": "two\n" })
    git(root, ["add", "undone.txt"])
    write(root, { "undone.txt": "one\n" })
    for (const path of ["a.txt", "a.bin"]) utimesSync(join(root, path), 1_000_000_000, 1_000_000_000)
    using review = live(root)
    expect(await review.open()).toMatchObject({ files: [], folders: [], cut: false })
  })

  test("a changed mode and a moved submodule are changes", async () => {
    const root = repository({ "a.txt": "one\n", "run.sh": "true\n" })
    git(root, ["init", "-q", "sub"])
    commit(join(root, "sub"), "Sub")
    commit(root, "Add sub")
    commit(join(root, "sub"), "Move")
    git(root, ["config", "core.filemode", "true"])
    git(root, ["update-index", "--chmod=+x", "run.sh"])
    if (process.platform !== "win32") chmodSync(join(root, "run.sh"), 0o755)
    using review = live(root)
    expect((await review.open()).files).toMatchObject([{ path: "run.sh", status: "modified", additions: 0 }, { path: "sub", status: "modified", additions: 1 }])
  })

  test("a nested repository is omitted with a warning", async () => {
    const root = repository()
    write(root, { "nested/a.txt": "one\n" })
    git(join(root, "nested"), ["init", "-q"])
    commit(join(root, "nested"), "Nested")
    using review = live(root)
    const frame = await review.open()
    expect(frame.files).toEqual([])
    expect(frame.warnings.length).toBeGreaterThan(0)
  })

  test("an edited file with Windows line endings shows only its edited line, with the rule in the system configuration", async () => {
    const root = repository({ "a.txt": "one\ntwo\nthree\n" })
    const system = join(temporaryDirectory("flywheel-review-system-"), "gitconfig")
    writeFileSync(system, "[core]\n\tautocrlf = true\n")
    write(root, { "a.txt": "one\r\n2\r\nthree\r\n" })
    using _system = environment({ GIT_CONFIG_SYSTEM: system, GIT_CONFIG_NOSYSTEM: "0" })
    using review = live(root)
    expect((await review.open()).files).toMatchObject([{ additions: 1, deletions: 1 }])
  })

  test("a GIT_DIR of this process does not lead to another repository", async () => {
    const root = repository()
    const other = repository({ "other.txt": "one\n" })
    using review = live(root)
    using _other = environment({ GIT_DIR: join(other, ".git") })
    expect(await review.open()).toMatchObject({ files: [], folders: [], cut: false })
  })
})

/** A program that leaves a mark when Git runs it, and the check that it can: without the check, a trap that Git never
 *  reaches would prove nothing. */
function trap() {
  const directory = temporaryDirectory("flywheel-review-trap-")
  const mark = join(directory, "ran")
  const program = join(directory, "trap.sh")
  writeFileSync(program, `#!/bin/sh\necho ran >> '${mark.replaceAll("\\", "/")}'\nexit 1\n`)
  chmodSync(program, 0o755)
  return {
    program: program.replaceAll("\\", "/"),
    ran: () => existsSync(mark),
    /** Plain Git with the same configuration runs the program. */
    isReachedBy(cwd: string, args: readonly string[]) {
      Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...PERSON }, stdin: "ignore", windowsHide: true })
      expect(existsSync(mark), `git ${args.join(" ")} reaches the program`).toBe(true)
      rmSync(mark)
    },
  }
}

async function readEverything(root: string) {
  using review = live(root)
  const frame = await review.open()
  for (const file of frame.files) await frame.patch(file.path)
  return frame
}

describe("a repository whose configuration names programs", () => {
  test("with a configured clean filter and a file system monitor runs neither", async () => {
    const root = repository({ ".gitattributes": "*.txt filter=trap\n", "a.txt": "one\n" })
    write(root, { "a.txt": "two\n", "untracked.txt": "fresh\n" })
    for (const key of ["filter.trap.clean", "filter.trap.process", "core.fsmonitor"]) {
      const { program, ran, isReachedBy } = trap()
      git(root, ["config", key, program])
      if (key.startsWith("filter")) git(root, ["config", "filter.trap.required", "true"])
      isReachedBy(root, ["status"])
      await readEverything(root)
      expect(ran(), key).toBe(false)
      git(root, ["config", "--unset", key])
    }
  })

  test("with a filter that the reads cannot turn off is refused, and does not run it", async () => {
    const root = repository({ ".gitattributes": "*.txt filter=a=b\n", "a.txt": "one\n" })
    write(root, { "a.txt": "two\n" })
    const { program, ran, isReachedBy } = trap()
    git(root, ["config", "filter.a=b.clean", program])
    isReachedBy(root, ["-c", "filter.a=b.clean=", "diff"])
    using review = live(root)
    expect(await review.open().catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("Git could not read"))
    expect(ran()).toBe(false)
  })

  test("with more filters than the reads can see is refused, and does not run the last one", async () => {
    const root = repository({ ".gitattributes": "*.txt filter=last\n", "a.txt": "one\n" })
    write(root, { "a.txt": "two\n" })
    const { program, ran, isReachedBy } = trap()
    const many = Array.from({ length: 700 }, (_, at) => `[filter "${"x".repeat(100)}${at}"]\n\tsmudge = cat\n`).join("")
    writeFileSync(join(root, ".git", "config"), `${await Bun.file(join(root, ".git", "config")).text()}${many}[filter "last"]\n\tclean = ${program}\n`)
    isReachedBy(root, ["diff"])
    using review = live(root)
    expect(await review.open().catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("Git could not read"))
    expect(ran()).toBe(false)
  })

  test("runs no external diff and no text conversion", async () => {
    const root = repository({ ".gitattributes": "*.txt diff=trap\n", "a.txt": "one\n" })
    write(root, { "a.txt": "two\n", "untracked.txt": "fresh\n" })
    commit(root, "Edit")
    write(root, { "a.txt": "three\n" })
    for (const key of ["diff.external", "diff.trap.command", "diff.trap.textconv"]) {
      const { program, ran, isReachedBy } = trap()
      git(root, ["config", key, program])
      isReachedBy(root, ["diff"])
      await readEverything(root)
      expect(ran(), key).toBe(false)
      git(root, ["config", "--unset", key])
    }
  })

  test("runs no filter of a submodule, and shows its new commit", async () => {
    const root = repository()
    write(root, { "sub/.gitattributes": "*.txt filter=trap\n", "sub/a.txt": "one\n" })
    const sub = join(root, "sub")
    git(sub, ["init", "-q"])
    commit(sub, "Sub")
    commit(root, "Add sub")
    const moved = commit(sub, "Move", { "a.txt": "two\n" })
    // Only the content tells this file from the committed one, so a status of the submodule must filter it.
    write(root, { "sub/a.txt": "six\n", "untracked.txt": "fresh\n" })
    utimesSync(join(sub, "a.txt"), 1_000_000_000, 1_000_000_000)
    const { program, ran, isReachedBy } = trap()
    git(sub, ["config", "filter.trap.clean", program])
    isReachedBy(root, ["status"])
    git(root, ["config", "diff.submodule", "diff"])
    isReachedBy(root, ["diff"])
    const frame = await readEverything(root)
    expect((await frame.patch("sub")).text).toContain(`+Subproject commit ${moved}`)
    expect(ran()).toBe(false)
  })

  test("runs no signature check on a signed commit", async () => {
    const root = repository()
    write(root, { "a.txt": "two\n", "untracked.txt": "fresh\n" })
    const [tree, parent] = [git(root, ["rev-parse", "HEAD^{tree}"]), git(root, ["rev-parse", "HEAD"])]
    const person = "Ann <ann@example.com> 1700000000 +0000"
    const signed = git(root, ["hash-object", "-t", "commit", "-w", "--stdin"], `tree ${tree}\nparent ${parent}\nauthor ${person}\ncommitter ${person}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n xx\n -----END PGP SIGNATURE-----\n\nSigned\n`)
    git(root, ["update-ref", "HEAD", signed])
    const { program, ran, isReachedBy } = trap()
    git(root, ["config", "gpg.program", program])
    git(root, ["config", "log.showSignature", "true"])
    isReachedBy(root, ["log"])
    await readEverything(root)
    expect(ran()).toBe(false)
  })

  test("fetches no missing object through the program of its remote, also with a Git that cannot turn that fetch off", async () => {
    const source = repository()
    git(source, ["config", "uploadpack.allowFilter", "true"])
    const root = join(temporaryDirectory("flywheel-review-partial-"), "partial")
    git(source, ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${source}`, root])
    const { program, ran, isReachedBy } = trap()
    git(root, ["config", "remote.origin.uploadpack", program])
    const range = trees(root)
    isReachedBy(root, ["log", "-p"])
    expect(await reads.patch(root, range, { path: "a.txt", status: "modified" }, signal)).toMatchObject({ ok: false, refusal: { kind: "failed" } })
    // As a Git before 2.45, which does not know the variable.
    const older = createGitReads((command, { env: { GIT_NO_LAZY_FETCH: _unknown, ...env } = {}, ...options } = {}) => ownedCommandRunner({ spawnOwned: unguardedSpawnOwned() })(command, { ...options, env }))
    expect(await older.patch(root, range, { path: "a.txt", status: "modified" }, signal)).toMatchObject({ ok: false, refusal: { kind: "failed" } })
    expect(ran()).toBe(false)
  })

  test("writes no index, whose lock the agent's own Git would wait for and whose hook is a program", async () => {
    const root = repository()
    write(root, { "untracked.txt": "fresh\n" })
    const { program, ran, isReachedBy } = trap()
    renameSync(program, join(program, "..", "post-index-change"))
    git(root, ["config", "core.hooksPath", join(program, "..")])
    // A new time on an unchanged file makes Git write the index again.
    utimesSync(join(root, "a.txt"), 1_000_000_000, 1_000_000_000)
    isReachedBy(root, ["status"])
    utimesSync(join(root, "a.txt"), 1_100_000_000, 1_100_000_000)
    await readEverything(root)
    expect(ran()).toBe(false)
  })

  test.skipIf(process.platform === "win32")("does not follow an untracked link", async () => {
    const root = repository()
    const target = join(temporaryDirectory("flywheel-review-target-"), "target.txt")
    writeFileSync(target, "one\ntwo\n")
    symlinkSync(target, join(root, "link"))
    symlinkSync(join(target, ".."), join(root, "link-to-folder"))
    using review = live(root)
    const frame = await review.open()
    expect(frame.files).toMatchObject([{ path: "link", additions: 1 }, { path: "link-to-folder", additions: 1 }])
    expect((await frame.patch("link")).text).toContain(`\n+${target}\n`)
    expect((await frame.patch("link-to-folder")).text).toContain(`\n+${join(target, "..")}\n`)
  })
})

test("an aborted read ends its Git process", async () => {
  const root = repository()
  const controller = new AbortController()
  const reason = new Error("closed")
  const waiting = async () => (await descendantProcesses(process.pid)).filter(({ argv }) => argv.join(" ").includes("sleep 60"))
  const spawnOwned = unguardedSpawnOwned()
  // Git runs a command here that ends only when the read ends it.
  const blocked = createGitReads(ownedCommandRunner({ spawnOwned: (_command, options) => spawnOwned(["git", "-c", "alias.wait=!sleep 60", "wait"], options) }))
  const read = blocked.files(root, trees(root), controller.signal).catch((error: unknown) => error)
  while ((await waiting()).length === 0) await Bun.sleep(20)
  controller.abort(reason)
  expect(await read).toBe(reason)
  expect(await waiting()).toEqual([])
  expect(await reads.files(root, trees(root), controller.signal).catch((error: unknown) => error)).toBe(reason)
})
