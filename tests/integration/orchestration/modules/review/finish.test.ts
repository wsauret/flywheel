import { expect, setDefaultTimeout, test } from "bun:test"
import { NOTHING_REVIEWED, type Checkpoint } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fixtureIn } from "./_ownership-fixture.js"

setDefaultTimeout(60_000)

const fixture = fixtureIn(temporaryDirectories())

test.each(["shared", "theirs"])("a finished review stays finished while Review is read between pushes and worktrees go (others change %s)", async theirs => {
  await using cleanup = new AsyncDisposableStack()
  const all = await fixture(cleanup)
  const { run, person, mine, openAt, finish } = all
  let checkpoint: Checkpoint = { checkpoint: null, ...NOTHING_REVIEWED }
  const view = async () => {
    const { files, others } = await openAt(mine, checkpoint)
    return { files, others }
  }
  const push = async (name: string, text = name) => {
    await run(`git fetch -q && git worktree add -q --detach ../${text} origin/main`)
    await run(`cd ../${text} && echo ${text} > ${name} && git add ${name} && git commit -qm ${text} && git push -q origin HEAD:main`)
    // A client reads the totals while the worktree stands and after it is gone.
    await view()
    await run(`git worktree remove --force ../${text}`)
    return view()
  }
  await push("first")
  await push("shared", "one")
  await person(`git clone -q ../remote ../elsewhere && cd ../elsewhere && echo two > ${theirs} && git add . && git commit -qm two && git push -q origin HEAD:main`)
  expect(await push("shared", "three")).toEqual(theirs === "shared" ? { files: ["first"], others: ["shared"] } : { files: ["first", "shared"], others: [] })
  checkpoint = await finish(mine, checkpoint)
  expect(await view()).toEqual({ files: [], others: [] })
  expect(await push("second")).toEqual({ files: ["second"], others: [] })
  expect(await push("third")).toEqual({ files: ["second", "third"], others: [] })
  checkpoint = await finish(mine, checkpoint)
  expect(await push("fourth")).toEqual({ files: ["fourth"], others: [] })
})