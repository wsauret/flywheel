import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createCliLauncher } from "../../../../../../../src/cli/account-service/runtime-launch.js"
import { ownedCommandRunner, type OwnedCommandRunner } from "../../../../../../../src/infra/owned-command.js"
import { createGitDir } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/git-directory.js"
import { WorkRepository } from "../../../../../../../src/orchestration/modules/cloud-agents/tool-host/files/work-repository.js"
import { temporaryDirectories } from "../../../../../../helpers/directories.js"

setDefaultTimeout(60_000)
const directory = temporaryDirectories()
let launcher: Awaited<ReturnType<typeof createCliLauncher>>
let run: OwnedCommandRunner
beforeAll(async () => {
  launcher = await createCliLauncher()
  run = ownedCommandRunner(launcher.scope)
})
afterAll(async () => { await launcher.dispose() })

test.each(["write-tree", "restore"])("an edit that Git cannot tell by size or time is in a later capture, also when it falls before the step %s", async (step) => {
  const top = directory("cloud-work-repository-")
  const [gitDir, tree] = [join(top, "files.git"), join(top, "tree")]
  const second = new Date("2026-01-01T00:00:00Z")
  const edit = (text: string): void => {
    writeFileSync(join(tree, "file.txt"), text)
    utimesSync(join(tree, "file.txt"), second, second)
  }
  mkdirSync(tree)
  await createGitDir(gitDir, "sha1", run)
  // A test can set the time of a change to the content, but not the time of a change to the entry.
  appendFileSync(join(gitDir, "config"), "[core]\ntrustctime = false\n")
  const git = async (...args: readonly string[]): Promise<string> => (await run(["git", `--git-dir=${gitDir}`, `--work-tree=${tree}`, ...args], { cwd: tree })).stdout.trim()

  let waits = false
  const repository = new WorkRepository(gitDir, tree, (command, options) => {
    if (waits && command.includes(step)) {
      waits = false
      // The index is as old as the edit, as when all of it happens in one second, and the step then writes it later.
      edit("BBBB\n")
      utimesSync(join(gitDir, "index"), second, second)
    }
    return run(command, options)
  }, [])
  edit("the base\n")
  // A file of the base that a later rule ignores makes each capture restore its entry.
  writeFileSync(join(tree, "kept.log"), "log\n")
  await git("add", "--all")
  const base = await repository.commit(await git("write-tree"))
  writeFileSync(join(tree, ".gitignore"), "*.log\n")
  edit("AAAA\n")
  if (step === "restore") await repository.take(base)

  waits = true
  await repository.take(base)
  expect(waits).toBe(false)
  const { tree: later } = await repository.take(base)
  expect(await git("show", `${later}:file.txt`)).toBe("BBBB")
})
