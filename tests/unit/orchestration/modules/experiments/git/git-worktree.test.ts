import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import { createExperimentWorktree, validateExperimentWorktree } from "../../../../../../src/orchestration/modules/experiments/git/git-worktree.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const result = (stdout: string, exitCode = 0, stderr = "") => ({
  exitCode, stdout, stderr, stdoutBytes: new TextEncoder().encode(stdout), timedOut: false,
})
const ROOT = resolve("/repo")
const LINKED = resolve("/repo-experiment-speed")
const FOREIGN = resolve("/other")
const SUBDIRECTORY = resolve(ROOT, "sub")
const COMMON = resolve(ROOT, ".git")

/** Git as it answers for the project checkout, one linked worktree of it, a
 *  subdirectory of the checkout, and the checkout of another repository. */
function git(status = "", calls: string[][] = []): OwnedCommandRunner {
  const placement = new Map([
    [ROOT, [ROOT, COMMON]],
    [LINKED, [LINKED, COMMON]],
    [SUBDIRECTORY, [ROOT, COMMON]],
    [FOREIGN, [FOREIGN, resolve(FOREIGN, ".git")]],
  ] as const)
  return async (argv) => {
    calls.push([...argv])
    const known = placement.get(argv[2] ?? "")
    if (!known) return result("", 128)
    if (argv.includes("--show-toplevel")) return result(`${known[0]}\n${known[1]}\n`)
    if (argv.includes("--git-common-dir")) return result(`${known[1]}\n`)
    return result(status)
  }
}

const validate = (workDir: string, executionCwd: string, run: OwnedCommandRunner) =>
  validateExperimentWorktree({ workDir, executionCwd, projectRoot: ROOT, run, canonicalize: async (path) => path })

test("admits the clean project checkout and a clean linked worktree of it that is the chat's current directory", async () => {
  const calls: string[][] = []
  await expect(validate(".", ROOT, git("", calls))).resolves.toBe(ROOT)
  await expect(validate(".", LINKED, git("", calls))).resolves.toBe(LINKED)
  expect(calls.slice(3)).toEqual([
    ["git", "-C", LINKED, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
    ["git", "-C", ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    ["git", "-C", LINKED, "status", "--porcelain", "--untracked-files=all"],
  ])
})

test("refuses a directory other than the current one, a dirty worktree, a non-root directory, a non-worktree, and another repository", async () => {
  await expect(validate(LINKED, ROOT, git())).rejects.toThrow("must equal the chat's current directory")
  await expect(validate(".", LINKED, git(" M src/a.ts\n"))).rejects.toThrow("must be clean")
  await expect(validate(".", SUBDIRECTORY, git())).rejects.toThrow("must equal the Git worktree root")
  await expect(validate(".", resolve("/plain"), git())).rejects.toThrow("must be a Git worktree root")
  await expect(validate(".", FOREIGN, git())).rejects.toThrow("must be a worktree of this project's repository")
})

describe("createExperimentWorktree", () => {
  const temporary = temporaryDirectories()

  /** A project checkout beside which worktrees are created, and Git as it
   *  answers it: `taken` branches exist, `add` answers the checkout, and a
   *  registered add lists the worktree until it is removed. */
  function project(answers: { readonly taken?: readonly string[]; readonly add?: { readonly exitCode: number; readonly registers: boolean }; readonly removeExit?: number; readonly fromCommonDir?: string } = {}) {
    const parent = realpathSync(temporary("experiment-worktree-"))
    const root = join(parent, "proj")
    mkdirSync(join(root, ".git"), { recursive: true })
    // The chat's current directory: the checkout itself, or one of another repository.
    const commonDir = answers.fromCommonDir ?? join(root, ".git")
    mkdirSync(commonDir, { recursive: true })
    const from = dirname(commonDir)
    const commands: string[] = []
    const listed = new Set<string>()
    const run: OwnedCommandRunner = async (argv) => {
      const directory = argv[2]
      const args = argv.slice(3)
      const line = args.join(" ")
      commands.push(line)
      if (line.endsWith("--git-common-dir")) return result(`${directory === root ? join(root, ".git") : commonDir}\n`)
      if (line === "rev-parse HEAD") return result("c0ffee\n")
      if (line.startsWith("rev-parse --verify")) return result("", answers.taken?.some((branch) => line.endsWith(`refs/heads/${branch}`)) ? 0 : 1)
      if (args[0] === "worktree" && args[1] === "add") {
        const add = answers.add ?? { exitCode: 0, registers: true }
        if (add.registers) listed.add(args[4] ?? "")
        return result("", add.exitCode, add.exitCode === 0 ? "" : "post-checkout hook failed")
      }
      if (line === "worktree list --porcelain") return result([...listed].map((path) => `worktree ${path}\nHEAD c0ffee\n`).join("\n"))
      if (args[0] === "worktree" && args[1] === "remove") return result("", answers.removeExit ?? 0, answers.removeExit ? "contains modified files" : "")
      return result("")
    }
    return { parent, root, commands, create: (goal: string) => createExperimentWorktree({ goal, from, projectRoot: root, run }) }
  }

  test("names a goal without letters or digits experiment, beside the project root", async () => {
    const { parent, create } = project()
    expect((await create("?!")).worktree).toEqual({ path: join(parent, "proj-experiment-experiment"), branch: "experiment-loop/experiment", baseCommit: "c0ffee" })
  })

  test("numbers past a directory and a branch that already hold the name", async () => {
    const { parent, create } = project({ taken: ["experiment-loop/speed-2"] })
    mkdirSync(join(parent, "proj-experiment-speed"))
    expect((await create("Speed")).worktree).toMatchObject({ path: join(parent, "proj-experiment-speed-3"), branch: "experiment-loop/speed-3" })
  })

  test("discard removes the worktree without force, then deletes its branch", async () => {
    const { parent, commands, create } = project()
    const { discard } = await create("speed")
    commands.length = 0
    await discard()
    expect(commands).toEqual([`worktree remove ${join(parent, "proj-experiment-speed")}`, "branch -d experiment-loop/speed"])
  })

  test("refuses a current directory of another repository before it creates anything", async () => {
    const other = project({ fromCommonDir: join(realpathSync(temporary("experiment-other-")), ".git") })
    await expect(other.create("speed")).rejects.toThrow("not in this project's Git repository")
    expect(other.commands.filter((line) => !line.endsWith("--git-common-dir"))).toEqual([])
  })

  test("removes a worktree that a failed add registered, and names it when Git keeps it", async () => {
    const failed = project({ add: { exitCode: 1, registers: true } })
    await expect(failed.create("speed")).rejects.toThrow("git worktree add failed: post-checkout hook failed")
    expect(failed.commands.slice(-2)).toEqual([`worktree remove ${join(failed.parent, "proj-experiment-speed")}`, "branch -d experiment-loop/speed"])

    const kept = project({ add: { exitCode: 1, registers: true }, removeExit: 1 })
    await expect(kept.create("speed")).rejects.toThrow(`The worktree ${join(kept.parent, "proj-experiment-speed")} on branch experiment-loop/speed remains: git worktree remove failed: contains modified files`)

    const unregistered = project({ add: { exitCode: 1, registers: false } })
    await expect(unregistered.create("speed")).rejects.toThrow("git worktree add failed: post-checkout hook failed")
    expect(unregistered.commands.at(-1)).toBe("worktree list --porcelain")
  })
})
