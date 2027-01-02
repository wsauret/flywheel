import { expect, test } from "bun:test"
import { mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { createSupervisorTestContext, disposeSupervisorTestContext } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createReviewOwnership } from "../../../../../src/orchestration/modules/review/ownership.js"
import { sameGeneration } from "../../../../../src/orchestration/modules/review/generation.js"
import { heldReview } from "../../../../../src/orchestration/modules/review/state.js"
import { recordSources } from "../../../../../src/orchestration/modules/review/facts.js"
import { createUnstartedChild } from "../subagents/_subagent-child-fixtures.js"
import { join } from "node:path"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { publicationHandoff } from "../../../../../src/orchestration/modules/subagents/execution/publication.js"
import { makeMockOwnedProcess, streamOf } from "../../agent-runtime/tools/bash/_bash-fixtures.js"

test("the publication observer gets the selected commit, not a newer remote tip or a refused claim", async () => {
  const commit = "a".repeat(40)
  const tip = "b".repeat(40)
  const results: unknown[] = []
  const target = { repository: ".", files: ["a"], gitDirectory: "/scratch/main/.git" }
  const handoff = publicationHandoff([target])
  for (const branch of ["main", "absent"]) {
    await handoff.accept?.({
      summary: "Published", files_modified: ["a"], publications: [{ repository: ".", branch, remote: "origin", commit }],
    }, {
      executionCwd: "/scratch/gone", sessionId: "ship",
      spawnOwned: async args => makeMockOwnedProcess({ stdout: streamOf(args.includes("ls-remote") ? `${tip}\trefs/heads/main\n` : "local") }),
      repositoryObservers: () => [{ publication: async event => { results.push(event) } }],
    })
  }
  expect(results).toMatchObject([
    { sessionId: "ship", commonDir: target.gitDirectory, files: ["a"], kind: "verified", commit },
    { sessionId: "ship", kind: "failed" },
  ])
})

const temporary = temporaryDirectories()

test("a landing of a child claims the worktree for its chat once, and costs the same with a long history", async () => {
  const ctx = createSupervisorTestContext(temporary("landing-"))
  try {
    const { parentSessionId: owner, childSessionId: actor, childConversationId: conversationId } = await createUnstartedChild(ctx.manager, ctx.baseDir)
    const base = realpathSync(ctx.baseDir)
    const checkout = join(base, "topic")
    const commonDir = join(base, ".git")
    const registration = join(commonDir, "worktrees", "topic")
    mkdirSync(registration, { recursive: true })
    mkdirSync(checkout)
    const link = join(checkout, ".git")
    writeFileSync(join(registration, "gitdir"), link)
    writeFileSync(join(registration, "commondir"), "../..")
    writeFileSync(link, `gitdir: ${registration}\n`)
    const eventWriter = asAsyncEventWriter(ctx.store)
    const counter = countStateRequests(asAsyncEventReadSurface(ctx.store))
    const history = heldReview(counter.reader, owner)
    const head = "a".repeat(40)
    const observer = createReviewOwnership({
      projectionReader: counter.reader, eventWriter, directories: { projectRoot: base },
      launcher: { spawnOwned: async () => makeMockOwnedProcess({ stdout: streamOf(`${head}\n`) }) },
    })
    const land = (path: string, applied = true) => observer.landing({ sessionIds: [actor], conversationId, applied: applied ? [path] : [], complete: applied })
    await land(join(checkout, "a"), false)
    await land(join(base, "a"))
    expect((await history.replay()).sources).toEqual([])
    await land(join(checkout, "a"))
    const { sources } = await history.replay()
    expect(sources).toMatchObject([{ ownerSessionId: owner, actorSessionId: actor, checkout, head, commits: [], published: false }])
    const claim = sources[0]!
    const cost = async () => {
      await land(join(checkout, "a"))
      counter.take()
      for (let i = 0; i < 3; i++) await land(join(checkout, "a"))
      return counter.take()
    }
    const few = await cost()
    await recordSources(eventWriter, Array.from({ length: 24 }, (_, i) => ({ ...claim, id: `claim-${i}`, checkout: join(base, `other-${i}`) })))
    const many = await cost()
    expect(many.length).toBe(few.length)
    expect(many.reduce((sum, read) => sum + read.facts, 0)).toBe(0)
    expect((await history.replay()).sources).toHaveLength(25)
    expect(await sameGeneration(claim)).toBe(true)
    renameSync(link, join(checkout, "old"))
    writeFileSync(link, `gitdir: ${registration}\n`)
    expect(await sameGeneration(claim)).toBe(false)
    await observer.dispose()
  } finally {
    await disposeSupervisorTestContext(ctx)
  }
})
