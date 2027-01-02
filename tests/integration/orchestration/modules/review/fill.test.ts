import { expect, setDefaultTimeout, test } from "bun:test"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { COMMIT, fill, fixtureIn, record, WORKTREE } from "./_ownership-fixture.js"

setDefaultTimeout(60_000)

const fixture = fixtureIn(temporaryDirectories())

test("the pushes from before Review observed commands are filled in once, from the chat's own sessions", async () => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { ctx, person, mine, other, files, history } = all
  const start = 1_900_000_000
  const at = (from: number, to: number) => [(start + from) * 1000, (start + to) * 1000] as const
  const push = async (name: string, second: number) => {
    await person(`echo ${name} > ${name} && git add ${name} && git commit -qm ${name} && GIT_COMMITTER_DATE="@${start + second} +0000" git push -q origin main`)
    return person("git rev-parse --short HEAD")
  }
  await push("before", 0)
  await push("alone", 100)
  const named = await push("named", 200)
  await push("beside", 201)
  await push("theirs", 300)
  await push("background", 560)
  await record(all, mine, "alone", "cd /gone && git push origin HEAD:main | tail -1", at(90, 101))
  await record(all, mine, "named", "git push", at(190, 210), `To remote\n   0000000..${named}  HEAD -> main`)
  await record(all, mine, "unnamed", "git push origin main", at(190, 210))
  await record(all, other, "theirs", "git push origin main", at(290, 310))
  await record(all, mine, "words", 'echo "git push" && git log', at(290, 310))
  await record(all, mine, "background", "git push origin main", at(500, 501))
  await ctx.store.append({ aggregateId: `session:${mine}`, sessionId: mine, version: 1, actor: "flywheel", type: "tool.background_command.recorded", timestamp: at(0, 561)[1],
    payload: { toolUseId: "background", processId: "1", description: "git push", startedAtMs: at(0, 500)[1], state: "settled", status: "completed", settledAtMs: at(0, 561)[1] } })
  expect((await history()).filled).toBe(false)
  await fill(all)
  const { filled, sources } = await history()
  expect({ filled, count: sources.length }).toEqual({ filled: true, count: 3 })
  expect(await files()).toEqual(["alone", "background", "named"])
  expect(await files(other)).toEqual([])
  // A fill that ended before its record credits nothing twice.
  await fill(all)
  expect((await history()).sources).toEqual(sources)
})

const UPDATE = "To remote\n   OLD..NEW  HEAD -> main"
test.each<readonly [name: string, command: string, output: string, expected: readonly string[]]>([
  ["both sides of an update", "git push origin HEAD:main", UPDATE, ["own"]],
  ["an update whose branch the stored preview cut off", "git push origin HEAD:main", "To remote\n   OLD..NEW  HEAD -> ma...", ["own"]],
  ["a forced update", "git push -f origin HEAD:main", "To remote\n + OLD...NEW HEAD -> main (forced update)", ["own"]],
  ["a log after the update", "git push origin HEAD:main && git log --oneline -3", `${UPDATE}\nNEW own\nOLD theirs`, ["own"]],
  ["a log after a quiet push", "git push -q origin HEAD:main && git log --oneline -3", "NEW own\nOLD theirs", []],
  ["a fetch before a quiet push", "git pull --rebase; git push -q origin HEAD:main", "From remote\n   0000000..OLD  main       -> origin/main", []],
  ["a new branch", "git push origin HEAD:feature", "To remote\n * [new branch]      HEAD -> feature", ["branch"]],
  ["an update of another branch", "git push origin HEAD:other", "To remote\n   OLD..NEW  HEAD -> other", []],
  ["a silent push to a branch that got one push", "git push -q origin HEAD:feature", "", ["branch"]],
])("a fill credits only what the recorded output names: %s", async (_name, command, output, expected) => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { person, mine, files } = all
  const start = 1_900_000_000
  const push = async (name: string, second: number, to: string) => {
    await person(`echo ${name} > ${name} && git add ${name} && git commit -qm ${name} && GIT_COMMITTER_DATE="@${start + second} +0000" git push -q origin HEAD:${to}`)
    return person("git rev-parse --short HEAD")
  }
  const old = await push("theirs", 100, "main")
  const own = await push("own", 105, "main")
  await push("branch", 107, "feature")
  await record(all, mine, "push", command, [(start + 90) * 1000, (start + 110) * 1000], output.replaceAll("OLD", old).replaceAll("NEW", own))
  await fill(all)
  expect(await files()).toEqual([...expected])
})

test.each<readonly [name: string, command: string, output: string, end: number]>([
  ["up to date", "git push origin main", "Everything up-to-date", 110],
  ["rejected", "git push origin main 2>&1 | tail -3", " ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'remote'", 110],
  ["a dry run", "git push --dry-run origin main", "To remote\n   0000000..HEAD  main -> main", 110],
  ["to another branch", "git push -q origin task", "", 110],
  ["over before the next second", "git push -q origin main", "", 99.5],
])("a fill does not credit the only push of the time to a command that was %s", async (_name, command, output, end) => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { person, mine, history, files } = all
  const start = 1_900_000_000
  await person(`${COMMIT} && GIT_COMMITTER_DATE="@${start + 100} +0000" git push -q origin main`)
  await record(all, mine, "push", command, [(start + 90) * 1000, (start + end) * 1000], output.replace("HEAD", await person("git rev-parse --short HEAD")))
  await fill(all)
  expect((await history()).filled).toBe(true)
  expect(await files()).toEqual([])
})

test("a silent push is credited in no repository when two of the project got one in its time", async () => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { person, mine, files } = all
  const date = 'GIT_COMMITTER_DATE="@1900000100 +0000"'
  await person(`${COMMIT} && ${date} git push -q origin main`)
  await person(`git clone -q ../remote nested && cd nested && ${COMMIT.replaceAll("mine", "nested")} && ${date} git push -q origin HEAD:main`)
  await record(all, mine, "push", "git push -q origin main", [1_900_000_090_000, 1_900_000_110_000])
  await fill(all)
  expect(await files()).toEqual([])
})

test("a fill reads the results of the push commands alone", async () => {
  const cost = async (others: number) => {
    await using cleanup = new AsyncDisposableStack()
    const all = await fixture(cleanup)
    const { mine, requests } = all
    for (let i = 0; i < others; i++) await record(all, mine, `other-${i}`, "git status && ls", [1000, 2000])
    await record(all, mine, "push", "git push -q origin main", [1000, 2000])
    requests()
    await fill(all)
    return requests().filter(({ query }) => query?.types?.includes("tool.result.recorded")).map(({ facts, query }) => ({ facts, asked: query?.toolUseIds }))
  }
  const few = await cost(1)
  expect(few).toEqual([{ facts: 1, asked: ["push"] }])
  expect(await cost(30)).toEqual(few)
})

test("a fill does not judge a push command that Review observed, and still fills in those from before", async () => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { start, run, person, mine, files, history } = all
  await person(`echo before > before && git add before && git commit -qm before && GIT_COMMITTER_DATE="@1700000100 +0000" git push -q origin main`)
  await record(all, mine, "before", "git push -q origin main", [1_700_000_090_000, 1_700_000_110_000])
  await run(`${WORKTREE} && git push -q origin task:main`)
  await person("git worktree add -q -b theirs ../their task")
  // Git logs whole seconds, and the pushes before must not be in the one of the command.
  await Bun.sleep(1100)
  const quiet = "git -C ../wt push -q origin task:main"
  const from = Date.now()
  const settle = await start(mine, quiet)
  await person(quiet)
  await person("cd ../their && echo theirs > theirs && git add theirs && git commit -qm theirs && git push -q origin theirs:main")
  await settle()
  await record(all, mine, "quiet", quiet, [from, Date.now()])
  expect(await files()).toEqual(["mine"])
  await fill(all)
  expect(await files()).toEqual(["before", "mine"])
  expect((await history()).filled).toBe(true)
})

test("a chat that started under observation has nothing to fill in, and its commands are not searched", async () => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { ctx, start, history, requests } = all
  await Bun.sleep(5)
  const chat = await ctx.manager.createChat({ name: "New" })
  const settle = await start(chat, "git push -q origin main")
  await settle()
  expect((await history(chat)).filled).toBe(true)
  const quiet = await ctx.manager.createChat({ name: "Without a push" })
  requests()
  await fill(all, quiet)
  expect(requests().filter(({ query }) => query?.types?.includes("tool.input.completed"))).toEqual([])
  expect((await history(quiet)).filled).toBe(true)
})

/** Pushes at a second of its own, as what comes after it does in a real project. */
const pushAt = (second: number, what: string) => `GIT_COMMITTER_DATE="@${second} +0000" git push -q origin ${what}`
const NEW_BRANCH = "To remote\n * [new branch]      task -> task"
const MERGE = (how: string) => `git clone -q ../remote ../elsewhere && cd ../elsewhere && git merge -q ${how} origin/task && git push -q origin HEAD:main`

test.each(["--no-ff --no-edit", "--ff-only"])("a fill credits the first push of a branch that the remote merged later (%s)", async how => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { person, mine, files } = all
  // The branch starts at work that somebody else had pushed to another branch before.
  await person(`git switch -q -c theirs && echo theirs > theirs && git add theirs && git commit -qm theirs && ${pushAt(1_700_000_000, "theirs")} && ${WORKTREE} && ${pushAt(1_700_000_100, "task")}`)
  await person(MERGE(how))
  // A clone also has the HEAD of its remote.
  await person("git fetch -q && git remote set-head origin main")
  await record(all, mine, "push", "git push origin task", [1_700_000_090_000, 1_700_000_110_000], NEW_BRANCH)
  await fill(all)
  expect(await files()).toEqual(["mine"])
})

test.each(["--no-ff --no-edit", "--ff-only"])("a fill shows a file once when the chat pushed its branch, merged it and went on (%s)", async how => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { person, mine, open } = all
  await person(`${pushAt(1_700_000_000, "main:early")} && ${WORKTREE} && ${pushAt(1_700_000_100, "task")}`)
  await person(`git merge -q ${how} task && echo more > mine && git commit -qam more && ${pushAt(1_700_000_200, "main")}`)
  // A later branch also holds the merged work.
  await person("git push -q origin main:later")
  await record(all, mine, "branch", "git push origin task", [1_700_000_090_000, 1_700_000_110_000], NEW_BRANCH)
  await record(all, mine, "main", "git push -q origin main", [1_700_000_190_000, 1_700_000_210_000])
  await fill(all)
  expect(await open()).toEqual({ files: ["mine"], others: [] })
})

test("a fill costs the same for each new branch, however many branches the chat pushed", async () => {
  const cost = async (count: number) => {
    await using cleanup = new AsyncDisposableStack()
    const all = await fixture(cleanup)
    const { person, mine, take, files } = all
    for (let i = 0; i < count; i++) {
      const at = 1_900_000_000 + i * 10
      await person(`git switch -q -c b${i} main && echo ${i} > f${i} && git add f${i} && git commit -qm ${i} && ${pushAt(at, `b${i}`)}`)
      await record(all, mine, `push-${i}`, `git push origin b${i}`, [(at - 2) * 1000, (at + 1) * 1000], `To remote\n * [new branch]      b${i} -> b${i}`)
    }
    take()
    await fill(all)
    const { processes } = take()
    expect(await files()).toHaveLength(count)
    return processes
  }
  const [few, some, many] = [await cost(2), await cost(6), await cost(10)]
  expect(many - some).toBe(some - few)
})