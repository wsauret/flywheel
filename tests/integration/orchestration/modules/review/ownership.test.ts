import { expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { LandingRecord } from "../../../../../src/orchestration/modules/cloud-agents/landing/landing-record.js"
import { recordReview } from "../../../../../src/orchestration/modules/review/facts.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { COMMIT, fill, fixtureIn, record, REMOVE, WORKTREE, write } from "./_ownership-fixture.js"

setDefaultTimeout(60_000)

const fixture = fixtureIn(temporaryDirectories())

test.each([
  ["a new branch", "true", "git worktree add -q -b task ../wt"],
  ["a new branch, named after the path", "true", "git worktree add -q ../wt -b task main 2>&1 | tail -2"],
  ["an existing branch", "git branch task", "git worktree add -q ../wt task"],
  ["no branch", "true", "git worktree add -q --detach ../wt"],
  ["a path that only the shell knows", "true", "W=../wt; git worktree add -q -b task $W"],
  ["a worktree from before the chat", "git worktree add -q -b task ../wt", "git -C ../wt add -A"],
  ["a worktree from before the chat, without a branch", "git worktree add -q --detach ../wt", "git -C ../wt add -A"],
  ["an add that failed first", "true", "git worktree add ../wt -b task absent || git worktree add -q ../wt -b task"],
])("edits and commits of the chat count in a worktree with %s", async (_name, before, command) => {
  await using cleanup = new AsyncDisposableStack()
  const { person, run, checkout, files, other } = await fixture(cleanup)
  await person(before)
  await run(command)
  write(checkout, "edit")
  expect(await files()).toEqual(["edit"])
  await run("cd ../wt && git add -A && git commit -qm edit")
  write(checkout, "later")
  expect(await files()).toEqual(["edit", "later"])
  await run('d=$(cd ../wt && pwd); git -C "$d" add later && git -C "$d" commit -qm later')
  expect(await files()).toEqual(["edit", "later"])
  await run("git -C ../wt switch -q -C kept && git worktree remove ../wt")
  expect(await files()).toEqual(["edit", "later"])
  expect(await files(other)).toEqual([])
})

test("the edits of a worktree are nobody's own once two chats ran commands there, and the commits stay with the chat that made them", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, runOther, checkout, files, other } = await fixture(cleanup)
  await run(WORKTREE)
  write(checkout, "edit")
  expect(await files()).toEqual(["edit", "mine"])
  // A command that only reads is no work there.
  await runOther("git -C ../wt log -1 && git -C ../wt status --short")
  expect(await files()).toEqual(["edit", "mine"])
  await runOther("git -C ../wt add edit")
  expect(await files()).toEqual(["mine"])
  await runOther("git -C ../wt commit -qm theirs")
  expect([await files(), await files(other)]).toEqual([["mine"], ["edit"]])
})

test("the edits in the main checkout can be anybody's, but the chat's commits there are its own", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, person, root, files, withCommits } = await fixture(cleanup)
  write(root, "mine")
  await run("git add mine")
  expect(await files()).toEqual([])
  await run("git commit -qm mine")
  write(root, "person")
  expect(await files()).toEqual(["mine"])
  await person("git add person && git commit -qm person")
  expect(await files()).toEqual(["mine"])
  write(root, "again")
  await run("git add again && git commit -qm again")
  expect(await files()).toEqual(["again", "mine"])
  await run("git push -q origin main")
  // The push brought the person's commit to the remote too.
  expect(await files()).toEqual(["again", "mine", "person"])
  expect(await withCommits()).toHaveLength(1)
})

test.each(["recorded", "unrecorded"])("files of another chat's agent that land in the worktree end the claim on its edits (%s)", async outcome => {
  await using cleanup = new AsyncDisposableStack()
  const { run, checkout, other, observer, writer, files } = await fixture(cleanup)
  await run(WORKTREE)
  const foreignWriter = createSessionFactWriter({ writer, sessionId: other })
  cleanup.defer(() => foreignWriter.dispose())
  const landing = new LandingRecord("foreign", "snapshot", {
    sessionIds: [other], conversationId: "other", repositoryObservers: () => [observer],
    writer: {
      stageSessionContentNodes: foreignWriter.stageSessionContentNodes,
      record(fact) {
        if (outcome === "unrecorded") foreignWriter.dispose()
        return foreignWriter.record(fact)
      },
    },
  }, undefined)
  write(checkout, "foreign")
  expect(await files()).toEqual(["foreign", "mine"])
  await landing.holds("foreign", join(checkout, "foreign"), undefined, { content: Buffer.from("foreign\n") })
  await landing.settle("landed")
  expect([await files(), await files(other)]).toEqual([["mine"], []])
})

test.each([
  ["in the command that also makes the worktree", [`${WORKTREE} && git push -q origin HEAD:main && ${REMOVE}`], ["mine"]],
  ["in the command that commits", ["git worktree add -q -b task ../wt", `cd ../wt && ${COMMIT} && git push -q origin HEAD:main && ${REMOVE}`], ["mine"]],
  ["in the command that amends", [WORKTREE, `cd ../wt && echo more > more && git add more && git commit -q --amend --no-edit && git push -q origin HEAD:main && ${REMOVE}`], ["mine", "more"]],
])("the pushed commit of a worktree that is removed %s counts", async (_name, commands, expected) => {
  await using cleanup = new AsyncDisposableStack()
  const { run, checkout, files, history } = await fixture(cleanup)
  for (const command of commands) await run(command)
  expect(existsSync(checkout)).toBe(false)
  expect(await files()).toEqual(expected)
  expect((await history()).sources.filter(({ published }) => published)).toHaveLength(1)
})

test("a push that ends after its tool call returned counts, and one that the remote refused does not", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, person, start, mine, files } = await fixture(cleanup)
  await person(WORKTREE)
  await person("git clone -q ../remote ../elsewhere && cd ../elsewhere && git commit -q --allow-empty -m theirs && git push -q origin HEAD:main")
  await run("git -C ../wt push -q origin task:main", 1)
  expect(await files()).toEqual([])
  const settle = await start(mine, "git -C ../wt push -q --force origin task:main")
  // Other commands of the chat run while the push still does.
  await run("git -C ../wt switch -q task")
  await person("git -C ../wt push -q --force origin task:main")
  expect(await files()).toEqual([])
  await settle()
  expect(await files()).toEqual(["mine"])
})

const REWRITES: readonly (readonly [string, readonly string[], readonly string[]])[] = [
  ["an amend", ["echo two > mine && git add mine && git commit -q --amend --no-edit"], ["mine"]],
  ["a squash", ["echo more > more && git add more && git commit -qm more", "git reset -q --soft HEAD~2 && git commit -qm both"], ["mine", "more"]],
  ["a rebase", ["git -C ../project commit -q --allow-empty -m next", "git rebase -q main"], ["mine"]],
]
test.each(REWRITES.flatMap(([how, commands, expected]) => [[how, "", commands, expected] as const, [how, " of a pushed branch", commands, expected] as const]))("a commit shows once, in its last version, after %s%s", async (_how, pushed, commands, expected) => {
  await using cleanup = new AsyncDisposableStack()
  const { run, person, files, withCommits } = await fixture(cleanup)
  await run(`${WORKTREE}${pushed ? " && git push -q origin task" : ""}`)
  for (const command of commands) await run(`cd ../wt && ${command}`)
  if (pushed) await run("git -C ../wt push -q --force origin task")
  expect(await files()).toEqual([...expected])
  const head = await person("git -C ../wt rev-parse HEAD")
  expect((await withCommits()).filter(({ checkout }) => checkout.endsWith("wt"))).toMatchObject([{ head, commits: [head] }])
  await run("git -C ../wt push -q origin HEAD:main")
  expect(await files()).toEqual([...expected])
  expect(await withCommits()).toMatchObject([{ head, published: true }])
})

test("a force push from another worktree replaces the version that was pushed before", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, files, withCommits } = await fixture(cleanup)
  await run(`${WORKTREE} && git push -q origin task && ${REMOVE}`)
  await run("git worktree add -q --detach ../again origin/task && cd ../again && git mv mine renamed && git commit -q --amend --no-edit && git push -q --force origin HEAD:task")
  expect(await files()).toEqual(["renamed"])
  expect(await withCommits()).toHaveLength(1)
})

test("a stopped rebase, a merge and a pull leave out what others made, and keep the chat's work", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, person, root, checkout, files } = await fixture(cleanup)
  await run("git worktree add -q -b task ../wt")
  write(root, "shared", "theirs")
  await person("git add shared && git commit -qm theirs")
  write(checkout, "shared", "mine")
  await run("git -C ../wt add shared && git -C ../wt commit -qm mine && git -C ../wt rebase main", 1)
  write(checkout, "shared", "both")
  await run("git -C ../wt add shared && git -C ../wt -c core.editor=true rebase --continue")
  expect(await files()).toEqual(["shared"])
  write(root, "upstream")
  await person("git add upstream && git commit -qm upstream")
  await run("git -C ../wt merge -q --no-edit main")
  write(checkout, "later")
  await run("git -C ../wt add later && git -C ../wt commit -qm later")
  expect(await files()).toEqual(["later", "shared"])
  write(root, "pulled")
  await person("git add pulled && git commit -qm pulled")
  await run("git -C ../wt pull -q --rebase . main")
  expect(await files()).toEqual(["later", "shared"])
})

test("work on several branches of one worktree all counts, also after the switch back", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, person, files } = await fixture(cleanup)
  await run(WORKTREE)
  await run("cd ../wt && git switch -q -c aside main && echo aside > aside && git add aside && git commit -qm aside && git switch -q task")
  expect(await files()).toEqual(["aside", "mine"])
  await run("cd ../wt && echo more > more && git add more && git commit -qm more")
  expect(await files()).toEqual(["aside", "mine", "more"])
  // Work that no branch has any more is discarded, or is in other commits.
  await person("git branch -D aside")
  expect(await files()).toEqual(["mine", "more"])
})

test("work that lands through the main checkout is one source, and the worktree goes on from there", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, person, root, checkout, files, withCommits } = await fixture(cleanup)
  await run(WORKTREE)
  await run("git merge -q --ff-only task && git push -q origin main")
  expect(await withCommits()).toMatchObject([{ published: true }])
  write(root, "theirs")
  await person("git add theirs && git commit -qm theirs && git push -q origin main")
  await run("git -C ../wt reset -q --keep origin/main")
  write(checkout, "edit")
  expect(await files()).toEqual(["edit", "mine"])
  await run("git -C ../wt add edit && git -C ../wt commit -qm edit")
  await run("git merge -q --no-ff --no-edit task && git push -q origin main")
  expect(await files()).toEqual(["edit", "mine"])
  expect(await withCommits()).toHaveLength(2)
})

test("a pushed branch stays the chat's work after the remote squashed it and the branch is gone", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, person, files } = await fixture(cleanup)
  await run(`${WORKTREE} && git push -q origin task`)
  await person("git clone -q ../remote ../elsewhere && cd ../elsewhere && git merge -q --squash origin/task && git commit -qm squashed && git push -q origin HEAD:main && git push -q origin --delete task")
  await run("git -C ../wt fetch -q --prune && git -C ../wt switch -q --detach origin/main && git branch -D task")
  expect(await files()).toEqual(["mine"])
})

test("commits that two chats can have made at the same moment are in the group of other work for both", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, start, person, mine, other, open, checkout } = await fixture(cleanup)
  await run(WORKTREE)
  const settles = [await start(mine, "git -C ../wt commit -qm a"), await start(other, "git -C ../wt commit -qm b")]
  write(checkout, "anybody")
  await person("git -C ../wt add anybody && git -C ../wt commit -qm anybody")
  for (const settle of settles) await settle()
  expect(await open()).toEqual({ files: ["mine"], others: ["anybody"] })
  expect(await open(other)).toEqual({ files: [], others: ["anybody"] })
})

test("a push belongs to the chat whose checkout it came from, and to the group of other work when two chats push and the checkouts are gone", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { start, person, mine, other, open } = await fixture(cleanup)
  await person(`${WORKTREE} && git worktree add -q -b theirs ../their main && cd ../their && echo theirs > theirs && git add theirs && git commit -qm theirs`)
  const pushes = async (then: string) => {
    const settles = [await start(mine, "git -C ../wt push -q origin task:main"), await start(other, "git -C ../their push -q origin theirs:main")]
    await person(then)
    for (const settle of settles) await settle()
    return [await open(), await open(other)]
  }
  expect(await pushes("git -C ../wt push -q origin task:main")).toEqual([{ files: ["mine"], others: [] }, { files: [], others: [] }])
  const removed = "git -C ../their rebase -q task && git -C ../their push -q origin theirs:main && git worktree remove ../their && git worktree remove ../wt && git branch -D task theirs"
  expect(await pushes(removed)).toEqual([{ files: ["mine"], others: ["theirs"] }, { files: [], others: ["theirs"] }])
})

test("a push that commands of two chats can both have made is in the group of other work, and one that only its own chat can have made is not", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { start, person, mine, other, open } = await fixture(cleanup)
  await person("git worktree add -q -b task ../wt && cd ../wt && echo typed > typed && git add typed && git commit -qm typed")
  const push = "git -C ../wt push -q origin task:main"
  const settles = [await start(mine, push), await start(other, push)]
  await person(push)
  for (const settle of settles) await settle()
  expect([await open(), await open(other)]).toEqual([{ files: [], others: ["typed"] }, { files: [], others: ["typed"] }])
})

test.each([
  ["the same push, which had nothing left to do", "sleep 0; git -C ../wt push -q origin task:main"],
  ["a dry run", "git -C ../wt push -q --dry-run origin task:main"],
  ["a push to another branch", "git -C ../wt push -q origin task:elsewhere"],
  ["the removal of a branch", "git -C ../wt push -q origin :main"],
])("what another chat commits and pushes in the same worktree during %s is not the chat's", async (_name, command) => {
  await using cleanup = new AsyncDisposableStack()
  const { start, person, runOther, mine, other, files } = await fixture(cleanup)
  await person("git worktree add -q -b task ../wt")
  const settle = await start(mine, command)
  await runOther("cd ../wt && echo theirs > theirs && git add theirs && git commit -qm theirs && git push -q origin task:main")
  await settle()
  expect([await files(), await files(other)]).toEqual([[], ["theirs"]])
})

test.each([
  ["a dry run", "git -C ../wt push -q --dry-run origin task:main"],
  ["a push to another branch", "git -C ../wt push -q origin HEAD:elsewhere"],
  ["a reset in a place that only the shell knows", 'd=$(cd ../wt && pwd); git -C "$d" reset --soft HEAD'],
  ["a commit in a place that only the shell knows", 'd=$(cd ../wt && pwd); git -C "$d" commit -q --allow-empty -m empty'],
  ["an add in a place that only the shell knows", 'd=$(cd .. && pwd); git worktree add -q -b new "$d/new"'],
])("what the person pushes from a terminal during %s is not the chat's", async (_name, command) => {
  await using cleanup = new AsyncDisposableStack()
  const { start, person, mine, files } = await fixture(cleanup)
  await person("git worktree add -q -b task ../wt")
  await person("cd ../wt && echo typed > typed && git add typed && git commit -qm typed")
  const settle = await start(mine, command)
  await person("git -C ../wt push -q origin task:main")
  await person(command)
  await settle()
  expect(await files()).toEqual([])
})

test.each(["the chat", "the other chat"])("a push from a place that only the shell knows is never another chat's, when the command of %s ends first", async first => {
  await using cleanup = new AsyncDisposableStack()
  const { start, person, mine, other, files } = await fixture(cleanup)
  await person(WORKTREE)
  const settles = [await start(mine, 'd=$(pwd); git -C "$d" commit -q -m nothing'), await start(other, 'd=$(cd ../wt && pwd); git -C "$d" push -q origin task:main')]
  await person("git -C ../wt push -q origin task:main")
  for (const settle of first === "the chat" ? settles : settles.toReversed()) await settle()
  expect([await files(), await files(other)]).toEqual([[], ["mine"]])
})

test("a commit from a terminal is not the chat's when its command makes none there", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, start, person, mine, root, files } = await fixture(cleanup)
  await person("git branch side && git switch -q side")
  const settle = await start(mine, "git switch -q main && sleep 3")
  await person("git switch -q main && echo typed > typed && git add typed && git commit -qm typed")
  await settle()
  expect(await files()).toEqual([])
  await run("git worktree add -q -b task ../wt")
  const unknown = 'cd "$(cd ../wt && pwd)" && echo own > own && git add own && git commit -qm own'
  const settleUnknown = await start(mine, unknown)
  write(root, "again")
  await person("git add again && git commit -qm again")
  await person(unknown)
  await settleUnknown()
  expect(await files()).toEqual(["own"])
})

test.each([
  ["published", "live"], ["published", "filled"], ["unpublished", "live"], ["unpublished", "filled"],
])("a record without commits (%s) hides no push that starts from its commit (%s)", async (state, path) => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { person, root, mine, writer, run, files } = all
  await person(COMMIT)
  const head = await person("git rev-parse HEAD")
  const commonDir = join(root, ".git")
  await recordReview(writer, mine, { type: "review.source.recorded", payload: {
    id: "old", ownerSessionId: mine, actorSessionId: mine, repositoryId: new Bun.CryptoHasher("sha256").update(commonDir).digest("hex"), label: "project", commonDir, checkout: join(root, "../gone"),
    start: head, upstream: head, head, commits: [], published: state === "published",
  } })
  if (path === "live") await run("git push -q origin main")
  else {
    const before = Date.now() - 2000
    await person("git push -q origin main")
    await record(all, mine, "push", "git push origin HEAD:main", [before, Date.now() + 1000], `   0000000..${head.slice(0, 7)}  HEAD -> main`)
    await fill(all)
  }
  expect(await files()).toEqual(["mine"])
})

test.each([
  ["two pushes", "&& git push -q origin main"],
  ["one push", ""],
])("a force push that takes commits back takes them out of the totals, after %s", async (_name, between) => {
  await using cleanup = new AsyncDisposableStack()
  const { run, files } = await fixture(cleanup)
  await run(`echo a > a && git add a && git commit -qm a ${between} && echo b > b && git add b && git commit -qm b && git push -q origin main`)
  expect(await files()).toEqual(["a", "b"])
  await run("git reset -q --keep HEAD~1 && git push -q --force origin main")
  expect(await files()).toEqual(["a"])
  await run("git reset -q --keep HEAD~1 && git push -q --force origin main")
  expect(await files()).toEqual([])
})

test("a force push replaces the version of a worktree that still stands, and its edits still count", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, files, checkout } = await fixture(cleanup)
  await run(`${WORKTREE} && git push -q origin task`)
  await run("git worktree add -q --detach ../again origin/task && cd ../again && git mv mine renamed && git commit -q --amend --no-edit && git push -q --force origin HEAD:task")
  expect(await files()).toEqual(["renamed"])
  write(checkout, "edit")
  expect(await files()).toEqual(["edit", "renamed"])
})

test("work that the remote squashed stays when the chat uses the branch again", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, person, files } = await fixture(cleanup)
  await run(`${WORKTREE} && git push -q origin task`)
  await person("git clone -q ../remote ../elsewhere && cd ../elsewhere && git merge -q --squash origin/task && git commit -qm squashed && git push -q origin HEAD:main")
  await run("git -C ../wt fetch -q && git -C ../wt switch -q -C task origin/main")
  await run("cd ../wt && echo next > next && git add next && git commit -qm next && git push -q --force origin task")
  expect(await files()).toEqual(["mine", "next"])
})

test.each(["live", "filled"])("a push leaves out the commits that another chat made (%s)", async path => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { run, runOther, person, mine, other, files } = all
  const commit = (name: string) => `echo ${name} > ${name} && git add ${name} && git commit -qm ${name}`
  await person(commit("first"))
  await runOther(commit("theirs"))
  if (path === "live") {
    await run(commit("last"))
    await run("git push -q origin main")
  } else {
    await person(commit("last"))
    const before = Date.now() - 2000
    await person("git push -q origin main")
    await record(all, mine, "push", "git push origin main", [before, Date.now() + 1000], `   0000000..${await person("git rev-parse --short HEAD")}  main -> main`)
    await fill(all)
  }
  // The push brought the person's commit to the remote too.
  expect([await files(), await files(other)]).toEqual([["first", "last"], ["theirs"]])
})

test("a push of a merge leaves out the branch of another chat, and keeps the chat's commits on both sides of it", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, runOther, other, files } = await fixture(cleanup)
  await runOther("git worktree add -q -b theirs ../wt && cd ../wt && echo theirs > theirs && git add theirs && git commit -qm theirs")
  await run("echo first > first && git add first && git commit -qm first && git merge -q --no-ff --no-edit theirs && echo last > last && git add last && git commit -qm last")
  expect([await files(), await files(other)]).toEqual([["first", "last"], ["theirs"]])
  await run("git push -q origin main")
  expect([await files(), await files(other)]).toEqual([["first", "last"], ["theirs"]])
})

test("what the person commits or pushes in a terminal is not the chat's", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, start, person, root, mine, files } = await fixture(cleanup)
  await person("git clone -q ../remote ../elsewhere && cd ../elsewhere && echo theirs > theirs && git add theirs && git commit -qm theirs && git push -q origin HEAD:main")
  write(root, "person")
  await person("git add person && git commit -qm person")
  // The rebase makes the person's commit again.
  await run("git pull -q --rebase origin main")
  expect(await files()).toEqual([])
  await run("git worktree add -q -b task ../wt")
  await person("cd ../wt && echo typed > typed && git add typed && git commit -qm typed")
  await run(`cd ../wt && ${COMMIT}`)
  expect(await files()).toEqual(["mine"])
  await person("git commit -q --allow-empty -m next")
  await run("git -C ../wt rebase -q main")
  expect(await files()).toEqual(["mine"])
  // The person pushes during a long command of the chat that ends with a push of its own.
  const settle = await start(mine, "git -C ../wt push -q origin task:later")
  await person("git push -q origin main")
  await settle()
  expect(await files()).toEqual(["mine"])
})

test("a command in another repository, and one that makes nothing, leave no record", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { run, history } = await fixture(cleanup)
  await run("d=$(mktemp -d) && git init -q $d && git -C $d commit -q --allow-empty -m x; rm -rf $d")
  await run('d=$(pwd); git -C "$d" fetch -q && git -C "$d" branch spare')
  await run("git worktree remove ../gone", 128)
  await run("git switch -q spare && git switch -q main")
  expect((await history()).sources).toEqual([])
})

test("a publication that no command showed is credited once", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { person, root, checkout, mine, observer, files, withCommits } = await fixture(cleanup)
  await person("git worktree add -q -b before ../wt")
  const place = { sessionId: mine, checkout, commonDir: join(root, ".git"), files: ["mine"] }
  await observer.publication({ ...place, kind: "selected" })
  write(checkout, "mine")
  expect(await files()).toEqual(["mine"])
  await person("git -C ../wt add mine && git -C ../wt commit -qm mine")
  const commit = await person("git -C ../wt rev-parse HEAD")
  await person("git worktree remove ../wt && git branch -D before")
  await observer.publication({ ...place, kind: "failed" })
  expect(await files()).toEqual([])
  for (let i = 0; i < 2; i++) await observer.publication({ ...place, kind: "verified", commit })
  expect(await files()).toEqual(["mine"])
  expect(await withCommits()).toHaveLength(1)
})

test("a command costs the same processes and reads with many worktrees, sources and commits as with a few", async () => {
  const cost = async (count: number) => {
    await using cleanup = new AsyncDisposableStack()
    const { run, start, person, mine, take } = await fixture(cleanup)
    await person(Array.from({ length: count }, (_, i) => `git worktree add -q -b other-${i} ../other-${i}`).join(" && "))
    await run("git worktree add -q -b task ../wt")
    for (let i = 0; i < count; i++) {
      await run(`git -C ../other-${i} commit -q --allow-empty -m one`)
      await run(`git -C ../wt commit -q --allow-empty -m ${i} && git -C ../wt push -q origin task:main`)
    }
    const costs = []
    for (const command of [
      "git -C ../wt add -A", "git -C ../wt commit -q --allow-empty -m last", "git -C ../wt push -q origin task:main",
      'd=$(cd ../wt && pwd); git -C "$d" commit -q --allow-empty -m unknown', "git worktree add -q -b new ../new",
      "git -C ../wt commit -q --allow-empty -m both && git -C ../other-0 commit -q --allow-empty -m both", 'd=$(cd ../wt && pwd); git -C "$d" push -q origin task:main',
    ]) {
      take()
      const settle = await start(mine, command)
      const before = take()
      await person(command)
      await settle()
      costs.push({ command, before, after: take() })
    }
    return costs
  }
  const few = await cost(2)
  // A command waits for one process for each checkout where it can move HEAD, and for one for each repository when only
  // the shell knows the place.
  expect(few.map(({ before }) => before.processes)).toEqual([0, 1, 0, 1, 0, 2, 0])
  expect(await cost(12)).toEqual(few)
})

test("the records of development builds still read, and say nothing", async () => {
  await using cleanup = new AsyncDisposableStack()
  const { person, root, mine, writer, files } = await fixture(cleanup)
  const commonDir = join(root, ".git")
  const start = await person("git rev-parse HEAD")
  await person(COMMIT)
  const head = await person("git rev-parse HEAD")
  await recordReview(writer, mine, { type: "review.source.recorded", payload: {
    id: "old", ownerSessionId: mine, actorSessionId: mine, repositoryId: "repo", label: "project", commonDir, checkout: root, branch: "task", start, upstream: start, head, commits: [head], published: true,
  } })
  await recordReview(writer, mine, { type: "review.warning.recorded", payload: { warning: "Some agent files did not land in a checkout owned by this session." } })
  await recordReview(writer, mine, { type: "review.commits.unclaimed", payload: { commonDir, checkout: root, commits: [head] } })
  await recordReview(writer, mine, { type: "review.checkout.unclaimed", payload: { id: "old", commonDir, checkout: root, start } })
  expect(await files()).toEqual(["mine"])
})
