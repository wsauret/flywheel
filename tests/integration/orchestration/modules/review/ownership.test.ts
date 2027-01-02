import { expect, test } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ownedCommandRunner } from "../../../../../src/infra/owned-command.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { repositoryCommands } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash-write-credit.js"
import { interceptBashCommand, type ResolvedShellCommands } from "../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-command-policy.js"
import { LandingRecord } from "../../../../../src/orchestration/modules/cloud-agents/landing/landing-record.js"
import { sameGeneration } from "../../../../../src/orchestration/modules/review/generation.js"
import { NOTHING_REVIEWED } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { createReviewFrames } from "../../../../../src/orchestration/modules/review/git/frames.js"
import { createReviewOwnership } from "../../../../../src/orchestration/modules/review/ownership.js"
import { heldReview } from "../../../../../src/orchestration/modules/review/state.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createSupervisorTestContext, disposeSupervisorTestContext } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { unguardedSpawnOwned } from "../../../../helpers/real-process-fixture.js"

const temporary = temporaryDirectories()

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
    const scope = { ...projectFolders(root), userDataRoot: ctx.baseDir, cwd: root, env: process.env }
    expect(await interceptBashCommand(command, { scope, onResolved: parsed => { resolved = parsed } })).toBeNull()
    const settle = await observer.checkout({ sessionId, cwd: root, commands: repositoryCommands(command, resolved) })
    const { exitCode } = await execute(command).nothrow()
    expect(exitCode).toBe(expectedExit)
    await settle?.(exitCode)
  }
  async function files(expectedWarnings: string[] = []) {
    const { sources, warnings } = await history.replay()
    const result = await frames.open(sessionId, sources, { checkpoint: null, ...NOTHING_REVIEWED }, undefined, new AbortController().signal)
    if (!result.ok) throw new Error(result.error)
    expect([...warnings, ...result.value.warnings]).toEqual(expectedWarnings)
    return result.value.repositories.flatMap(repo => repo.files.map(file => file.path))
  }
  const publish = async () => {
    const commit = await shell("git -C ../wt rev-parse HEAD")
    await observer.publication({ kind: "verified", sessionId, checkout, commonDir: join(root, ".git"), files: ["mine"], commit })
  }
  const mine = async () => {
    writeFileSync(join(checkout, "mine"), "mine")
    await run("git -C ../wt add mine && git -C ../wt commit -qm mine")
  }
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
  return { shell, run, checkout, root, history, files, publish, mine, foreignLanding }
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
  const { run, mine, history, files, foreignLanding } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  await mine()
  await foreignLanding(outcome === "recorded")
  const warning = "Some Git changes could not be isolated to this session."
  expect((await history.replay()).warnings).toContain(warning)
  expect(await files([warning])).toEqual(["mine"])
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
  expect((await history.replay()).warnings).not.toEqual([])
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
  const { run, mine, publish, files, history, root } = await fixture(cleanup)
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
  expect((await history.replay()).warnings).not.toEqual([])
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
