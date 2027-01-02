import { expect } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ownedCommandRunner } from "../../../../../src/infra/owned-command.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { repositoryCommands } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash-write-credit.js"
import { interceptBashCommand, type ResolvedShellCommands } from "../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-command-policy.js"
import { readableSources } from "../../../../../src/orchestration/modules/review/claims.js"
import { fillPushes } from "../../../../../src/orchestration/modules/review/fill.js"
import { sameGeneration } from "../../../../../src/orchestration/modules/review/generation.js"
import { afterReview, NOTHING_REVIEWED, type Checkpoint } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { createReviewFrames } from "../../../../../src/orchestration/modules/review/git/frames.js"
import { createReviewOwnership } from "../../../../../src/orchestration/modules/review/ownership.js"
import { heldReview } from "../../../../../src/orchestration/modules/review/state.js"
import { createSupervisorTestContext, disposeSupervisorTestContext } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { unguardedSpawnOwned } from "../../../../helpers/real-process-fixture.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"

export const { signal } = new AbortController()

/** A project with a remote, and two chats in it. `../wt` is the worktree that most tests use. */
export const fixtureIn = (temporary: (prefix: string) => string) => async (cleanup: AsyncDisposableStack) => {
  const base = realpathSync(temporary("review-owner-"))
  const root = join(base, "project")
  const checkout = join(base, "wt")
  mkdirSync(root)
  const ctx = createSupervisorTestContext(join(base, "state"))
  cleanup.defer(() => disposeSupervisorTestContext(ctx))
  const [mine, other] = [await ctx.manager.createChat({ name: "Mine" }), await ctx.manager.createChat({ name: "Other" })]
  const counter = countStateRequests(asAsyncEventReadSurface(ctx.store))
  const { reader } = counter
  const writer = asAsyncEventWriter(ctx.store)
  let processes = 0
  const spawn = unguardedSpawnOwned()
  const launcher = { spawnOwned: (...input: Parameters<typeof spawn>) => { processes++; return spawn(...input) } }
  const observer = createReviewOwnership({ directories: { projectRoot: root }, projectionReader: reader, eventWriter: writer, launcher })
  cleanup.defer(() => observer.dispose())
  const frames = createReviewFrames({ reader, writer, stateDir: projectStateDir(ctx.baseDir), command: ownedCommandRunner({ spawnOwned: spawn }), sameGeneration, memory: new Map() })
  const execute = (raw: string) => Bun.$`${{ raw }}`.cwd(root).env({
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Ann", GIT_AUTHOR_EMAIL: "ann@example.com", GIT_COMMITTER_NAME: "Ann", GIT_COMMITTER_EMAIL: "ann@example.com",
  }).quiet()
  /** What the person does in a terminal. */
  const person = async (raw: string) => (await execute(raw)).text().trim()
  await person("git init -q -b main && echo base > base && git add base && git commit -qm base && git init -q --bare -b main ../remote && git remote add origin ../remote && git push -q origin main")

  /** Starts a command of an agent of `sessionId`, and answers what its end does. */
  async function start(sessionId: string, command: string) {
    let resolved: ResolvedShellCommands | undefined
    const placement = { cwd: root, env: process.env }
    expect(await interceptBashCommand(command, { placement, onResolved: parsed => { resolved = parsed } })).toBeNull()
    const settle = await observer.checkout({ sessionId, cwd: root, commands: repositoryCommands(command, resolved) })
    return async () => {
      await settle?.(0)
      // A claim on a checkout is recorded after the command returned.
      await observer.exclusive(async () => {})
    }
  }
  const runAs = (sessionId: string) => async (command: string, expectedExit = 0) => {
    const settle = await start(sessionId, command)
    const { exitCode, stderr } = await execute(command).nothrow()
    if (exitCode !== expectedExit) throw new Error(`${command}: ${stderr.toString()}`)
    await settle()
  }
  const history = (sessionId = mine) => heldReview(reader, sessionId).replay()
  const withCommits = async () => (await history()).sources.filter(({ commits }) => commits.length > 0)
  async function openAt(sessionId: string, checkpoint: Checkpoint) {
    const { sources } = await history(sessionId)
    const result = await frames.open(sessionId, await readableSources(reader, sources), checkpoint, undefined, signal)
    if (!result.ok) throw new Error(result.error)
    expect(result.value.warnings).toEqual([])
    const { repositories, snapshot } = result.value
    return { snapshot, files: repositories.flatMap(({ files }) => files.map(({ path }) => path)), others: repositories.flatMap(({ others }) => others.map(({ path }) => path)) }
  }
  const open = async (sessionId = mine) => {
    const { files, others } = await openAt(sessionId, { checkpoint: null, ...NOTHING_REVIEWED })
    return { files, others }
  }
  /** Finishes the review that opens now. */
  async function finish(sessionId: string, before: Checkpoint): Promise<Checkpoint> {
    const { snapshot } = await openAt(sessionId, before)
    const result = await frames.finish({ sessionId, snapshot, checkpoint: before.checkpoint }, signal)
    if (!result.ok) throw new Error(result.error)
    return { checkpoint: (before.checkpoint ?? 0) + 1, ...afterReview(before, result.value) }
  }
  const files = async (sessionId = mine) => (await open(sessionId)).files
  const take = () => {
    const counted = { processes, reads: counter.take().length }
    processes = 0
    return counted
  }
  return { ctx, root, checkout, mine, other, observer, reader, writer, person, start, run: runAs(mine), runOther: runAs(other), history, withCommits, open, openAt, finish, files, take, requests: counter.take }
}
type Fixture = Awaited<ReturnType<ReturnType<typeof fixtureIn>>>

export const write = (checkout: string, name: string, text = name) => { writeFileSync(join(checkout, name), `${text}\n`) }
export const COMMIT = "echo mine > mine && git add mine && git commit -qm mine"
export const WORKTREE = `git worktree add -q -b task ../wt && cd ../wt && ${COMMIT}`
export const REMOVE = "cd - && git worktree remove --force ../wt && git branch -D task"

/** Records a shell command of a session as its runtime does. */
export async function record({ ctx }: Fixture, sessionId: string, id: string, command: string, [start, end]: readonly [start: number, end: number], output = "") {
  const fact = { aggregateId: `session:${sessionId}`, sessionId }
  await ctx.store.append({ ...fact, type: "tool.input.completed", version: 2, actor: "agent", timestamp: start, payload: {
    toolUseId: id, providerCallId: id, providerToolName: "bash", toolName: "bash", modelRequestId: "request", input: { command }, inputBytes: 1, inputSha256: "", inputPreview: "",
    executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
  } })
  await ctx.store.append({ ...fact, type: "tool.result.recorded", version: 3, actor: "flywheel", timestamp: end, payload: { toolUseId: id, outcome: "ok", contentPreview: output } })
}

/** Fills the chat's history in from what its sessions recorded. */
export const fill = ({ mine, observer, reader, writer }: Fixture, sessionId = mine) =>
  fillPushes({ ...observer, projectionReader: reader, eventWriter: writer }, sessionId, signal)
