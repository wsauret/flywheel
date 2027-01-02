import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ownedCommandRunner } from "../../../../../src/infra/owned-command.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { repositoryCommands } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash-write-credit.js"
import { interceptBashCommand, type ResolvedShellCommands } from "../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-command-policy.js"
import { LandingRecord } from "../../../../../src/orchestration/modules/cloud-agents/landing/landing-record.js"
import { recordReview } from "../../../../../src/orchestration/modules/review/facts.js"
import { sameGeneration } from "../../../../../src/orchestration/modules/review/generation.js"
import { NOTHING_REVIEWED } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { createReviewFrames } from "../../../../../src/orchestration/modules/review/git/frames.js"
import { createReviewOwnership } from "../../../../../src/orchestration/modules/review/ownership.js"
import { heldReview } from "../../../../../src/orchestration/modules/review/state.js"
import { unclaimedWork } from "../../../../../src/orchestration/modules/review/unclaimed.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createSupervisorTestContext, disposeSupervisorTestContext } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { unguardedSpawnOwned } from "../../../../helpers/real-process-fixture.js"

setDefaultTimeout(60_000)

const temporary = temporaryDirectories()
const editsIn = (checkout: string) => `project: The uncommitted edits in ${checkout} are not included. Review cannot tell who made them.`
const commitOutside = (commit: string) => `project: Commit ${commit} is not included. Review cannot confirm that this session made it.`

async function fixture(cleanup: AsyncDisposableStack) {
  const base = realpathSync(temporary("review-owner-"))
  const root = join(base, "project")
  const checkout = join(base, "wt")
  mkdirSync(root)
  const ctx = createSupervisorTestContext(join(base, "state"))
  cleanup.defer(() => disposeSupervisorTestContext(ctx))
  const sessionId = await ctx.manager.createChat({ name: "Owner" })
  const reader = asAsyncEventReadSurface(ctx.store)
  const writer = asAsyncEventWriter(ctx.store)
  const launcher = { spawnOwned: unguardedSpawnOwned() }
  const services = { directories: { projectRoot: root }, projectionReader: reader, eventWriter: writer, launcher }
  const observer = createReviewOwnership(services)
  cleanup.defer(() => observer.dispose())
  const history = heldReview(reader, sessionId)
  const frames = createReviewFrames({ reader, writer, stateDir: projectStateDir(ctx.baseDir), command: ownedCommandRunner(launcher), sameGeneration })
  const execute = (raw: string) => Bun.$`${{ raw }}`.cwd(root).env({
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Ann", GIT_AUTHOR_EMAIL: "ann@example.com", GIT_COMMITTER_NAME: "Ann", GIT_COMMITTER_EMAIL: "ann@example.com",
  }).quiet()
  const shell = async (raw: string) => (await execute(raw)).text().trim()
  await shell("git init -q -b main && git commit -q --allow-empty -m base")
  const run = async (command: string, expectedExit = 0) => {
    let resolved: ResolvedShellCommands | undefined
    const placement = { cwd: root, env: process.env }
    expect(await interceptBashCommand(command, { placement, onResolved: parsed => { resolved = parsed } })).toBeNull()
    const settle = await observer.checkout({ sessionId, cwd: root, commands: repositoryCommands(command, resolved) })
    const { exitCode } = await execute(command).nothrow()
    expect(exitCode).toBe(expectedExit)
    await settle?.(exitCode)
  }
  /** What Review says that it leaves out. */
  const leftOut = async () => unclaimedWork(ownedCommandRunner(launcher), reader, await history.replay(), new AbortController().signal)
  async function files(expectedWarnings: string[] = []) {
    const { sources, warnings } = await history.replay()
    const result = await frames.open(sessionId, sources, { checkpoint: null, ...NOTHING_REVIEWED }, undefined, new AbortController().signal)
    if (!result.ok) throw new Error(result.error)
    expect([...warnings, ...await leftOut(), ...result.value.warnings]).toEqual(expectedWarnings)
    return result.value.repositories.flatMap(repo => repo.files.map(file => file.path))
  }
  const finish = () => recordReview(writer, sessionId, { type: "review.finished", payload: { files: [], packs: [] } })
  const publish = async () => {
    const commit = await shell("git -C ../wt rev-parse HEAD")
    await observer.publication({ kind: "verified", sessionId, checkout, commonDir: join(root, ".git"), files: ["mine"], commit })
  }
  const mine = async () => {
    writeFileSync(join(checkout, "mine"), "mine")
    await run("git -C ../wt add mine && git -C ../wt commit -qm mine")
  }
  const commitOf = async (directory: string) => (await shell(`git -C ${directory} rev-parse HEAD`)).slice(0, 9)
  async function foreignLanding(recorded: boolean) {
    await observer.dispose()
    const other = await ctx.manager.createChat({ name: "Other" })
    const resumed = createReviewOwnership({ ...services, projectionReader: asAsyncEventReadSurface(ctx.store) })
    cleanup.defer(() => resumed.dispose())
    const foreignWriter = createSessionFactWriter({ writer, sessionId: other })
    cleanup.defer(() => foreignWriter.dispose())
    const landing = new LandingRecord("foreign", "snapshot", {
      sessionIds: [other], conversationId: "other", repositoryObservers: () => [resumed],
      writer: {
        stageSessionContentNodes: foreignWriter.stageSessionContentNodes,
        record(fact) {
          if (!recorded) foreignWriter.dispose()
          return foreignWriter.record(fact)
        },
      },
    }, undefined)
    const path = join(checkout, "foreign")
    const content = Buffer.from("foreign")
    writeFileSync(path, content)
    await landing.holds("foreign", path, undefined, { content })
    const result = await landing.settle("landed")
    if (recorded) expect(result.evidence).toBeDefined()
    else expect(result.unrecorded).toContain("store refused the record")
  }
  return { shell, run, checkout, root, history, leftOut, commitOf, observer, sessionId, files, finish, publish, mine, foreignLanding }
}

test.each(["../wt -b feat/x main", "-b feat/x ../wt 2>&1 | tail -2"])("Review claims git worktree add %s", async args => {
  await using cleanup = new AsyncDisposableStack()
  const { run, checkout, files } = await fixture(cleanup)
  await run(`git worktree add -q ${args}`)
  writeFileSync(join(checkout, "mine"), "mine")
  expect(await files()).toEqual(["mine"])
})

test("a clean registration survives a later failure in the same shell", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, checkout, files } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt && cd ../wt && false", 1)
  writeFileSync(join(checkout, "later"), "later")
  expect(await files()).toEqual(["later"])
})

test.each(["recorded", "unrecorded"])("foreign landing after restart stops live attribution but preserves confirmed commits (%s)", async outcome => {
  await using cleanup = new AsyncDisposableStack()
  const { run, shell, checkout, mine, files, foreignLanding } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  await mine()
  await foreignLanding(outcome === "recorded")
  expect(await files([editsIn(checkout)])).toEqual(["mine"])
  await shell("git -C ../wt clean -qf")
  expect(await files()).toEqual(["mine"])
})

test("a commit after cd remains visible after a later edit", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, checkout, files } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  writeFileSync(join(checkout, "mine"), "mine")
  await run("cd ../wt && git add -A && git commit -qm mine")
  writeFileSync(join(checkout, "later"), "later")
  await run('git -C ../wt add later && git -C ../wt commit -m "title\nbody"')
  expect(await files()).toEqual(["later", "mine"])
})

test.each(["pull", "pull -q --rebase . main"])("Review excludes upstream files after git %s", async pull => {
  await using cleanup = new AsyncDisposableStack()
  const { run, shell, root, mine, files } = await fixture(cleanup)
  await run("git worktree add -q --track -b task ../wt main")
  if (pull !== "pull") await mine()
  writeFileSync(join(root, "other"), "other")
  await shell("git add other && git commit -qm other")
  await run(`git -C ../wt ${pull}`)
  expect(await files()).toEqual(pull === "pull" ? [] : ["mine"])
})

test("Review follows a soft reset and a new commit but refuses a reset to an unrelated branch", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, shell, mine, files, history } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  await mine()
  await run("git -C ../wt reset --soft HEAD~1")
  await run("git -C ../wt commit -qm replacement")
  expect(await files()).toEqual(["mine"])
  expect((await history.replay()).sources[0]?.commits).toEqual([await shell("git -C ../wt rev-parse HEAD")])
  await shell("git commit -q --allow-empty -m other")
  await run("git -C ../wt reset --soft main")
  await files(["project: The checkout changed or is missing. Only confirmed commits are included."])
})

test("reset to an updated remote after publication keeps the session changes and excludes upstream", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, mine, publish, shell, files, root } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  await mine()
  await publish()
  await shell("git merge --ff-only task")
  writeFileSync(join(root, "other"), "other")
  await shell("git add other && git commit -qm other && git update-ref refs/remotes/origin/main HEAD")
  await run("git -C ../wt reset --keep origin/main")
  expect(await files()).toEqual(["mine"])
})
test("publication, parent fast-forward and clean removal preserve the file without alerts", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, shell, mine, publish, files, commitOf, root } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  await mine()
  await publish()
  await run("git merge --ff-only task")
  await run("git checkout -- mine")
  expect(await files()).toEqual(["mine"])
  await run("git worktree remove ../wt")
  expect(await files()).toEqual(["mine"])
  writeFileSync(join(root, "unowned"), "outside")
  await run("git add unowned && git commit -qm unowned")
  expect(await files([commitOutside(await commitOf("."))])).toEqual(["mine"])
  await shell("git reset -q --hard HEAD~1")
  expect(await files()).toEqual(["mine"])
})

test.each([
  ["a failed add before the right one", "git worktree add ../wt -b task .", 128, "git worktree add -q ../wt -b task"],
  ["a detached checkout that stays clean", "git worktree add -q --detach ../spike main && git -C ../spike log -1", 0, "git worktree add -q -b task ../wt"],
  ["a Git command that moves no branch", 'd=$(pwd); git -C "$d" fetch -q && git -C "$d" branch spare', 0, "git worktree add -q -b task ../wt"],
  ["a commit in another repository", "d=$(mktemp -d) && git init -q $d && git -C $d commit -q --allow-empty -m x; rm -rf $d", 0, "git worktree add -q -b task ../wt"],
  ["the removal of a checkout that is gone", "git worktree remove ../gone", 128, "git worktree add -q -b task ../wt"],
  ["a checkout of a variable", "true", 0, "W=../wt; git worktree add -q -b task $W"],
  ["an edit in the command that adds the checkout", "true", 0, "git worktree add -q -b task ../wt && echo early > ../wt/mine"],
])("Review leaves nothing out after %s", async (_name, first, exit, add) => {
  await using cleanup = new AsyncDisposableStack()
  const { run, checkout, files } = await fixture(cleanup)
  await run(first, exit)
  await run(add)
  writeFileSync(join(checkout, "mine"), "mine")
  expect(await files()).toEqual(["mine"])
})

test("a commit in the command that adds the checkout belongs to the session", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, files } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt && cd ../wt && echo mine > mine && git add mine && git commit -qm mine")
  expect(await files()).toEqual(["mine"])
})

test("a rebase that stops at a conflict keeps the session's branch", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, shell, root, checkout, files } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  writeFileSync(join(root, "shared"), "theirs")
  await shell("git add shared && git commit -qm theirs")
  writeFileSync(join(checkout, "shared"), "mine")
  await run("git -C ../wt add shared && git -C ../wt commit -qm mine && git -C ../wt rebase main", 1)
  writeFileSync(join(checkout, "shared"), "both")
  await run("git -C ../wt add shared && git -C ../wt -c core.editor=true rebase --continue")
  writeFileSync(join(checkout, "later"), "later")
  await run("git -C ../wt add later && git -C ../wt commit -qm later")
  expect(await files()).toEqual(["later", "shared"])
})

test("a commit that only the shell can place still follows the session's own branch", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, checkout, files } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  writeFileSync(join(checkout, "mine"), "mine")
  await run('d=$(cd ../wt && pwd); git -C "$d" add mine && git -C "$d" commit -qm mine')
  writeFileSync(join(checkout, "later"), "later")
  await run("git -C ../wt add later && git -C ../wt commit -qm later")
  expect(await files()).toEqual(["later", "mine"])
})

test.each(["../spike", '"$(cd ../spike && pwd)"'])("work in a detached checkout is named while it is there (%s)", async spike => {
  await using cleanup = new AsyncDisposableStack()
  const { run, root, leftOut, commitOf } = await fixture(cleanup)
  const directory = join(root, "..", "spike")
  await run("git worktree add -q --detach ../spike")
  expect(await leftOut()).toEqual([])
  writeFileSync(join(directory, "edit"), "edit")
  expect(await leftOut()).toEqual([editsIn(directory)])
  await run(`git -C ${spike} add edit && git -C ${spike} commit -qm edit`)
  expect(await leftOut()).toEqual([commitOutside(await commitOf("../spike"))])
  await run("git worktree remove ../spike")
  expect(await leftOut()).toEqual([])
})

test("a checkout that only the shell can name is named when it holds work", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, root, leftOut } = await fixture(cleanup)
  await run('n=$(echo spike); git worktree add -q -b "$n" "../$n" && echo edit > "../$n/edit"')
  expect(await leftOut()).toEqual([editsIn(join(root, "..", "spike"))])
})

test("a commit on another branch of the session's checkout stays named after the switch back", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, mine, files, finish, commitOf } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  await mine()
  await run("git -C ../wt switch -q -c aside && git -C ../wt commit -q --allow-empty -m aside")
  const aside = await commitOf("../wt")
  await run("git -C ../wt switch -q task")
  expect(await files([commitOutside(aside)])).toEqual(["mine"])
  await finish()
  expect(await files()).toEqual(["mine"])
  await run("git -C ../wt switch -q aside && git -C ../wt commit -q --allow-empty -m more")
  const more = await commitOf("../wt")
  await run("git -C ../wt switch -q task")
  expect(await files([commitOutside(more)])).toEqual(["mine"])
})

test("a publication from a checkout without an owner is named, and a rebase onto new upstream work is not", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, shell, checkout, root, observer, sessionId, leftOut, commitOf } = await fixture(cleanup)
  await shell("git worktree add -q -b before ../wt")
  const place = { sessionId, checkout, commonDir: join(root, ".git"), files: ["mine"] }
  await shell("git commit -q --allow-empty -m upstream")
  await run("git -C ../wt rebase -q main")
  expect(await leftOut()).toEqual([])
  writeFileSync(join(checkout, "mine"), "mine")
  await observer.publication({ ...place, kind: "selected" })
  expect(await leftOut()).toEqual([editsIn(checkout)])
  await shell("git -C ../wt add mine && git -C ../wt commit -qm mine")
  await observer.publication({ ...place, kind: "verified", commit: await shell("git -C ../wt rev-parse HEAD") })
  expect(await leftOut()).toEqual([commitOutside(await commitOf("../wt"))])
})

test("forced removal of dirty work stays uncertain", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, checkout, history } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  writeFileSync(join(checkout, "lost"), "lost")
  await run("git worktree remove --force ../wt")
  expect((await history.replay()).sources.at(-1)?.published).toBe(false)
})
test("a clean removal retains confirmed commits", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, mine, files } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  await mine()
  await run("git worktree remove ../wt")
  expect(await files()).toEqual(["mine"])
})
