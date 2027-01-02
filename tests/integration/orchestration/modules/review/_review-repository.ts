import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ownedCommandRunner } from "../../../../../src/infra/owned-command.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { afterReview, NOTHING_REVIEWED, type Checkpoint, type FinishedReview } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { createReviewFrames } from "../../../../../src/orchestration/modules/review/git/frames.js"
import { createGitTotals } from "../../../../../src/orchestration/modules/review/git/totals.js"
import type { FrameOptions } from "../../../../../src/orchestration/modules/review/git/trees.js"
import type { ReviewSource } from "../../../../../src/orchestration/modules/review/facts.js"
import type { ReviewResult, ReviewScope } from "../../../../../src/protocol/modules/review/index.js"
import { unguardedSpawnOwned } from "../../../../helpers/real-process-fixture.js"

const { signal } = new AbortController()

export const PERSON = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Ann", GIT_AUTHOR_EMAIL: "ann@example.com", GIT_COMMITTER_NAME: "Ann", GIT_COMMITTER_EMAIL: "ann@example.com" }

export function git(cwd: string, args: readonly string[], input = ""): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...PERSON }, stdin: Buffer.from(input), windowsHide: true })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

export function write(root: string, files: { readonly [path: string]: string }): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

export function commit(root: string, title: string, files: { readonly [path: string]: string } = {}): string {
  write(root, files)
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "--allow-empty", "-m", title])
  return git(root, ["rev-parse", "HEAD"])
}

export const sessionId = "chat"
export const repositoryId = "repo"
export const empty: Checkpoint = { checkpoint: null, ...NOTHING_REVIEWED }

/** The checkpoint that the session records for a finished review. */
export function finished(before: Checkpoint, answer: ReviewResult<FinishedReview>): Checkpoint {
  if (!answer.ok) throw new Error(answer.error)
  return { checkpoint: (before.checkpoint ?? 0) + 1, ...afterReview(before, answer.value) }
}

interface CommandHook {
  /** Runs before each Git command starts. */
  before?: (subcommand: string) => void
}

function subcommandOf([, ...args]: readonly string[]): string {
  const at = args.findIndex((arg, index) => !arg.startsWith("-") && args[index - 1] !== "-c")
  return args[at] ?? ""
}

/** Real repositories and Review over them, in directories that the test file removes. */
export function reviewRepositories(temporaryDirectory: (prefix: string) => string) {
  function repository(files: { readonly [path: string]: string } = { "a.txt": "one\ntwo\nthree\n" }): string {
    const root = realpathSync(temporaryDirectory("flywheel-review-git-"))
    git(root, ["init", "-q", "-b", "main"])
    commit(root, "Base", files)
    return root
  }

  function live(root: string) {
    const stateDir = projectStateDir(temporaryDirectory("review-state-"))
    const writer = createRuntimeEventStore(join(stateDir, "history.sqlite"))
    const run = ownedCommandRunner({ spawnOwned: unguardedSpawnOwned() })
    let calls = 0
    let given = 0
    const started: string[] = []
    const hook: CommandHook = {}
    const options: FrameOptions = {
      stateDir, writer, reader: asAsyncEventReadSurface(writer), sameGeneration: async () => true, memory: new Map(),
      command: (command, settings) => {
        calls++
        given += command.join(" ").length + (settings?.stdin?.length ?? settings?.stdinBytes?.length ?? 0)
        const subcommand = subcommandOf(command)
        started.push(subcommand)
        hook.before?.(subcommand)
        return run(command, settings)
      },
    }
    const frames = createReviewFrames(options)
    // No time counts as recent for a clock that runs ahead.
    const totals = createGitTotals(options, () => Date.now() + 60_000)
    /** The totals of the next process of the service, which knows nothing of this one. */
    const restarted = () => createGitTotals({ ...options, memory: new Map() }, () => Date.now() + 60_000)
    const base = git(root, ["rev-parse", "HEAD"])
    const source = {
      id: "main", repositoryId, checkout: root, commonDir: join(root, ".git"),
      ownerSessionId: sessionId, actorSessionId: sessionId, label: "Files", start: base, upstream: base, head: base, commits: [], published: false,
    }
    async function open(sources: readonly ReviewSource[] = [source], checkpoint: Parameters<typeof frames.open>[2] = empty, scope?: ReviewScope) {
      calls = 0
      const result = await frames.open(sessionId, sources, checkpoint, scope, signal)
      if (!result.ok) throw new Error(result.error)
      const { snapshot, repositories, warnings, outdated } = result.value
      const listing = repositories[0]!
      const request = { sessionId, snapshot, repositoryId, requestId: "read" }
      const file = (path: string) => {
        const found = [...listing.files, ...listing.others].find(item => item.path === path)
        if (!found) throw new Error(`Missing ${path}`)
        return found
      }
      return {
        ...listing, warnings, outdated, calls, request, file,
        async patch(path: string, whole = false) {
          const answer = await frames.patch({ ...request, fileId: file(path).id, whole }, signal)
          if (!answer.ok) throw new Error(answer.error)
          return answer.value
        },
        finish: () => frames.finish({ sessionId, snapshot, checkpoint: checkpoint.checkpoint }, signal),
      }
    }
    /** The Git subcommands that started since the last call. */
    const spent = () => started.splice(0)
    /** How many characters Git was given since the last call: each commit, tree and path that it has to look at. */
    const told = () => { const all = given; given = 0; return all }
    return { frames, totals, restarted, options, hook, spent, told, source, open, stateDir, [Symbol.dispose]: () => writer.close() }
  }

  return { repository, live }
}
