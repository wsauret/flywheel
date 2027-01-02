import { expect, test } from "bun:test"
import { mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { createSupervisorTestContext, disposeSupervisorTestContext } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { LandingRecord } from "../../../../../src/orchestration/modules/cloud-agents/landing/landing-record.js"
import { createReviewOwnership } from "../../../../../src/orchestration/modules/review/ownership.js"
import { checkoutGeneration, sameGeneration } from "../../../../../src/orchestration/modules/review/generation.js"
import { heldReview } from "../../../../../src/orchestration/modules/review/state.js"
import { recordSource } from "../../../../../src/orchestration/modules/review/facts.js"
import { createUnstartedChild } from "../subagents/_subagent-child-fixtures.js"
import { join } from "node:path"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { publicationHandoff } from "../../../../../src/orchestration/modules/subagents/execution/publication.js"
import { makeMockOwnedProcess, ownedSpawnProbe, streamOf } from "../../agent-runtime/tools/bash/_bash-fixtures.js"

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

test("a child landing attaches only applied files to the original checkout generation, even after restart", async () => {
  const ctx = createSupervisorTestContext(temporary("landing-"))
  try {
    const { parentSessionId: owner, childSessionId: actor, childConversationId: conversationId } = await createUnstartedChild(ctx.manager, ctx.baseDir)
    const unrelated = await ctx.manager.createChat({ name: "Other" })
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
    const id = await checkoutGeneration(checkout, commonDir)
    const eventWriter = asAsyncEventWriter(ctx.store)
    const source = {
      id, ownerSessionId: owner, actorSessionId: owner, repositoryId: "repo", commonDir,
      checkout, branch: "topic", label: "repo", start: "base", head: "local", upstream: "base", commits: ["first", "local"], published: false,
    }
    await recordSource(eventWriter, owner, source)
    const counter = countStateRequests(asAsyncEventReadSurface(ctx.store))
    const services = { projectionReader: counter.reader, eventWriter, directories: { projectRoot: base }, launcher: ownedSpawnProbe() }
    const history = heldReview(counter.reader, owner)
    const observer = createReviewOwnership(services)
    const writer = createSessionFactWriter({ writer: eventWriter, sessionId: actor })
    const target = { writer, conversationId, sessionIds: [actor], repositoryObservers: () => [observer] }
    const landing = new LandingRecord("one", "private-snapshot", target, undefined)
    const path = join(checkout, "a")
    await landing.holds("a", path, undefined, { content: Buffer.from("edit") })
    landing.notApplied("b", "conflict")
    expect((await landing.settle("conflict")).evidence).toBeDefined()
    writer.dispose()
    expect(await history.replay()).toMatchObject({
      sources: [{ actorSessionId: actor, head: "local", upstream: "base" }], warnings: [expect.stringContaining("did not land")],
    })
    const readsPerLanding = async () => {
      counter.take()
      for (let i = 0; i < 3; i++) await observer.landing({ sessionIds: [actor], conversationId, applied: [path], complete: true })
      return counter.take()
    }
    await history.replay()
    const baseline = await readsPerLanding()
    for (let i = 0; i < 24; i++) {
      await recordSource(eventWriter, owner, `Unrelated warning ${i}`)
      await recordSource(eventWriter, unrelated, {
        ...source, ownerSessionId: unrelated, actorSessionId: unrelated, id: `claim-${i}`, checkout: join(base, `other-${i}`),
      })
    }
    await history.replay()
    await observer.landing({ sessionIds: [actor], conversationId, applied: [path], complete: true })
    const repeated = await readsPerLanding()
    expect(repeated.length).toBe(baseline.length)
    expect(repeated.reduce((sum, read) => sum + read.facts, 0)).toBe(0)
    const foreign = "e".repeat(40)
    const moved = createReviewOwnership({
      ...services, launcher: { spawnOwned: async args => makeMockOwnedProcess({ stdout: streamOf(args.includes("rev-parse") ? foreign : "") }) },
    })
    await (await moved.checkout({ sessionId: actor, cwd: checkout, commands: [["commit", "-m", "next"]] }))?.(0)
    await moved.dispose()
    // A branch that moved outside an observed command is not followed. Review compares it with the record itself.
    expect((await history.replay()).sources[0]?.head).toBe("local")
    // Earlier builds recorded this without what it was about, so no client shows it again.
    const { warnings } = await history.replay()
    await recordSource(eventWriter, owner, "Some Git changes could not be isolated to this session.")
    expect((await history.replay()).warnings).toHaveLength(warnings.length)
    const selection = { sessionId: actor, files: ["a"], commonDir, checkout }
    await observer.publication({ ...selection, kind: "verified", commit: "external" })
    expect(await history.replay()).toMatchObject({ sources: [{ published: false }], unclaimed: { commits: [{ commonDir, commits: ["external"] }] } })
    await observer.dispose()
    const resumed = createReviewOwnership({ ...services, projectionReader: asAsyncEventReadSurface(ctx.store) })
    await resumed.publication({ ...selection, kind: "verified", commit: "local" })
    await resumed.publication({ ...selection, kind: "verified", commit: "local" })
    expect((await history.replay()).sources).toMatchObject([
      { published: true, head: "local", commits: ["first", "local"] },
      { published: false, start: "local", commits: [] },
    ])
    const writerHistory = heldReview(counter.reader, unrelated)
    const before = await writerHistory.replay()
    await resumed.landing({ sessionIds: [unrelated], conversationId: "other", applied: [path], complete: true })
    const other = await writerHistory.replay()
    expect(other.sources).toEqual(before.sources)
    expect(other.warnings).toEqual([expect.stringContaining("did not land")])
    expect((await history.replay()).sources).toMatchObject([
      { published: true, head: "local", commits: ["first", "local"] },
      { published: true, start: "local", commits: [] },
    ])
    expect((await history.replay()).unclaimed.checkouts).toEqual([{ id, commonDir, checkout, start: "local" }])
    renameSync(link, join(checkout, "old"))
    writeFileSync(link, `gitdir: ${registration}\n`)
    expect(await sameGeneration(source)).toBe(false)
    await resumed.dispose()
  } finally {
    await disposeSupervisorTestContext(ctx)
  }
})
