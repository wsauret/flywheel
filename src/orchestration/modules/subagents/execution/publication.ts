import { Option, Schema } from "effect"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import type { ToolContext } from "../../../agent-runtime/tools/types.js"
import type { HandoffToolSchema } from "../../../agent-runtime/tools/sessions/handoff-tool-schema.js"

const selection = Schema.Struct({
  repository: Schema.NonEmptyString,
  files: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  remote: Schema.optionalKey(Schema.NonEmptyString),
  branch: Schema.optionalKey(Schema.NonEmptyString),
  pull_request: Schema.optionalKey(Schema.Boolean),
})
const selections = Schema.Array(selection).check(Schema.isMinLength(1))
export const publicationInput = {
  ...Schema.toJsonSchemaDocument(selections).schema,
  description: "Required only when delegating publication. One entry per repository: repository is . for the current repository or a nested repository directory, files are paths from that repository's root. Omit remote and branch for the normal target. For a requested PR set pull_request and name the feature branch.",
}
const target = Schema.Struct({
  ...selection.fields,
  destination: Schema.optionalKey(Schema.Struct({
    remote: Schema.String, branch: Schema.String, urlHash: Schema.String, repositoryId: Schema.String,
    base: Schema.String, contents: Schema.String, revision: Schema.optionalKey(Schema.String),
  })),
})
const targets = Schema.NonEmptyArray(target)
type Target = typeof target.Type
const report = Schema.Struct({
  repository: Schema.NonEmptyString,
  remote: Schema.optionalKey(Schema.NonEmptyString),
  branch: Schema.optionalKey(Schema.NonEmptyString),
  commit: Schema.optionalKey(Schema.NonEmptyString),
  pull_request: Schema.optionalKey(Schema.NonEmptyString),
  problem: Schema.optionalKey(Schema.Literals(["git", "access", "verification"])),
  detail: Schema.optionalKey(Schema.NonEmptyString),
  recovery: Schema.optionalKey(Schema.NonEmptyString),
})
const submission = Schema.Struct({
  summary: Schema.NonEmptyString,
  files_modified: Schema.Array(Schema.String),
  publications: Schema.Array(report).check(Schema.isMinLength(1)),
})
const prefix = "Publication scope: "
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
type Context = Pick<ToolContext, "executionCwd" | "spawnOwned" | "signal">

function relativePath(path: string): boolean {
  return !isAbsolute(path) && !path.includes("\0") && !path.split(/[\\/]/).includes("..")
}

class CheckFailed extends Error {}

async function repositoryGit(repository: string, context: Context) {
  if (!context.spawnOwned) throw new CheckFailed("Git execution is unavailable")
  const run = ownedCommandRunner({ spawnOwned: context.spawnOwned })
  let cwd = await realpath(context.executionCwd)
  if (repository !== ".") {
    const nested = await realpath(resolve(cwd, repository))
    if (!relativePath(relative(cwd, nested))) throw new CheckFailed("Repository is outside the execution directory")
    cwd = nested
  }
  const command = (index?: string) => async (...args: string[]) => {
    const result = await run(["git", "--no-replace-objects", "--literal-pathspecs", ...args], {
      cwd, signal: context.signal, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...(index ? { GIT_INDEX_FILE: index } : {}) },
    })
    if (result.timedOut || result.exitCode !== 0 || result.stdoutTruncated) {
      throw new CheckFailed(`Git ${args[0]} ${result.timedOut ? "timed out" : `failed (exit ${result.exitCode})`}`)
    }
    return result.stdout.replace(/\r?\n$/, "")
  }
  const git = command()
  const root = await realpath(await git("rev-parse", "--show-toplevel"))
  if (repository !== "." && root !== cwd) throw new CheckFailed("Expected a nested repository root")
  cwd = root
  return { git, command }
}
type Git = Awaited<ReturnType<typeof repositoryGit>>["git"]

async function selectedContents(git: Git, tree: string, files: readonly string[]) {
  const entries = await git("ls-tree", "-rz", tree, "--", ...files)
  return new Bun.CryptoHasher("sha256").update(entries).digest("hex")
}

// Git applies the same filters and file modes as whole-file staging. Never touch the caller's index.
async function snapshotSelection(repo: Awaited<ReturnType<typeof repositoryGit>>, base: string, files: readonly string[]) {
  const status = await repo.git("status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z", "--", ...files)
  if (!status) {
    const revision = await repo.git("log", "-1", "--format=%H", base, "--", ...files)
    return { revision, contents: await selectedContents(repo.git, base, files) }
  }
  const directory = await mkdtemp(join(tmpdir(), "ship-"))
  try {
    const git = repo.command(join(directory, "index"))
    await git("read-tree", base || "--empty")
    await git("add", "-A", "--", ...status.split("\0").filter(Boolean).map((row) => row.slice(3)))
    return { contents: await selectedContents(git, await git("write-tree"), files) }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function configuredDestination(git: Git, remote: string) {
  const url = await git("remote", "get-url", "--push", "--all", "--", remote)
  if (!url || url.includes("\n")) throw new CheckFailed("Expected one configured push URL")
  const commonDir = await git("rev-parse", "--path-format=absolute", "--git-common-dir")
  const repositoryId = new Bun.CryptoHasher("sha256").update(commonDir).digest("hex")
  return { url, repositoryId, urlHash: new Bun.CryptoHasher("sha256").update(url).digest("hex") }
}

async function bindTarget(selectionInput: typeof selection.Type, context: Context): Promise<Target> {
  let scope = selectionInput
  try {
    const repo = await repositoryGit(scope.repository, context)
    const { git } = repo
    const current = await git("branch", "--show-current")
    // The method can leave a detached merge checkout for a parent recheck.
    if (!current && !(scope.remote && scope.branch)) throw new CheckFailed("Detached checkout needs an explicit destination")
    const refs = current
      ? await git("for-each-ref", "--format=%(objectname)%00%(push:remotename)%00%(push:remoteref)%00%(upstream:remoteref)", `refs/heads/${current}`)
      : await git("rev-parse", "HEAD")
    const [base = "", pushRemote, pushRef, upstream] = refs.split("\0")
    const remotes = (await git("remote")).split("\n")
    const remote = scope.remote ?? (pushRemote || (remotes.length === 1 && remotes[0]) || "origin")
    const ref = pushRef || (upstream && await git("config", "--default", "simple", "--get", "push.default") === "upstream" ? upstream : undefined)
    const branch = scope.branch ?? (ref ? ref.replace(/^refs\/heads\//, "") : current)
    scope = { ...scope, remote, branch }
    if (!remotes.includes(remote)) throw new CheckFailed("No configured push remote")
    await git("check-ref-format", `refs/heads/${branch}`)
    const { urlHash, repositoryId } = await configuredDestination(git, remote)
    const snapshot = await snapshotSelection(repo, base, scope.files)
    return { ...scope, destination: { remote, branch, urlHash, repositoryId, base, ...snapshot } }
  } catch {
    // Still let Ship diagnose a missing Git installation, target, or access. No proof can pass without the binding.
    return scope
  }
}

/** Bind the caller's selection before Ship can mutate Git. The run's recorded brief keeps the binding on Resume. */
export async function publicationBrief(value: unknown, prompt: string, context: Context): Promise<string | undefined> {
  const items = Option.getOrUndefined(Schema.decodeUnknownOption(selections, { onExcessProperty: "error" })(value))
  if (!items || new Set(items.map((item) => item.repository)).size !== items.length) return undefined
  if (items.some((item) => !relativePath(item.repository) || (item.pull_request && !item.branch)
    || item.files.some((path) => !relativePath(path) || path === "."))) return undefined
  const bound = await Promise.all(items.map((item) => bindTarget({ ...item, files: item.files.map((file) => file.split(sep).join("/")) }, context)))
  return `${prefix}${JSON.stringify(bound)}\n${prompt}`
}

/** Read only the runtime's first line. A legacy free-form brief has no verifiable scope. */
export function publicationScope(prompt: string) {
  if (!prompt.startsWith(prefix)) return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(targets))(prompt.slice(prefix.length).split("\n", 1)[0]))
}

async function verifyCommit(git: Git, scope: Target, commit: string) {
  const binding = scope.destination
  if (!binding || !oid.test(commit)) throw new CheckFailed("Missing dispatch binding or full commit id")
  const { base, revision, contents } = binding
  await git("merge-base", "--is-ancestor", commit, "HEAD")
  if (revision !== undefined) {
    if (revision !== commit) throw new CheckFailed("Commit is not the rechecked selected revision")
  } else {
    if (commit === base) throw new CheckFailed("Commit predates the selected changes")
    if (base) await git("merge-base", "--is-ancestor", base, commit)
  }
  if (await selectedContents(git, commit, scope.files) !== contents) throw new CheckFailed("Committed contents differ from the whole selected files. Recheck the changed selection before continuing")
}

async function checkPublication(scope: Target, claim: typeof report.Type, context: Context) {
  if (claim.problem) return { ...claim, verified: false }
  const { commit, remote, branch } = claim
  try {
    const binding = scope.destination
    if (!binding || !commit || remote !== binding.remote || branch !== binding.branch) throw new CheckFailed("Destination does not match the recorded dispatch")
    const { git } = await repositoryGit(scope.repository, context)
    await verifyCommit(git, scope, commit)
    const { url, urlHash, repositoryId } = await configuredDestination(git, remote)
    if (repositoryId !== binding.repositoryId || urlHash !== binding.urlHash) throw new CheckFailed("Repository or configured push destination changed")
    const ref = `refs/heads/${branch}`
    const [tip, name] = (await git("ls-remote", "--exit-code", "--refs", "--", url, ref)).split("\t")
    if (!tip || !oid.test(tip) || name !== ref) throw new CheckFailed("Missing remote branch")
    if (tip !== commit) {
      // Fetch only the advertised object, without moving tracking refs or another command's FETCH_HEAD.
      await git("fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", "--", url, tip)
      await git("merge-base", "--is-ancestor", commit, tip)
    }
    if (scope.pull_request && !claim.pull_request?.startsWith("https://")) throw new CheckFailed("Missing requested pull request URL")
    return { ...claim, verified: true, tip }
  } catch (error) {
    return { ...claim, verified: false, problem: "verification", detail: error instanceof CheckFailed ? error.message : "Git verification unavailable", recovery: "Check the selected commit and configured push target, then retry publication without duplicating the commit." }
  }
}

/** Only a new Ship brief has a bound scope. Never upgrade a pre-contract handoff to a verified publication. */
export function publicationHandoff(scope: typeof targets.Type): HandoffToolSchema {
  return {
    input: Schema.toJsonSchemaDocument(submission).schema,
    async accept(raw, context) {
      const input = Option.getOrUndefined(Schema.decodeUnknownOption(submission, { onExcessProperty: "error" })(raw))
      if (!input || input.publications.length !== scope.length
        || input.publications.some((claim, i) => claim.repository !== scope[i]?.repository || !(claim.problem ? claim.detail?.trim() && claim.recovery?.trim() : claim.remote && claim.branch && claim.commit && oid.test(claim.commit)))) {
        const message = "Give one result per repository in dispatch order: repository, remote, branch and full commit id, or repository, problem, detail and recovery."
        return { ok: false, payload: raw, problems: [{ path: "publications", message }], issues: [message], recovery: "Correct the handoff, not the repository.", repairs: [], notes: [] }
      }
      const publications = await Promise.all(scope.flatMap((item, i) => {
        const claim = input.publications[i]
        return claim ? [checkPublication(item, claim, context)] : []
      }))
      return { ok: true, payload: { publications, summary: input.summary, files_modified: input.files_modified }, repairs: [], notes: [] }
    },
  }
}
