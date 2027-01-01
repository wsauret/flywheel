import { Option, Schema } from "effect"
import { lstat, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path"
import type { AgentDefinition } from "../../../../infra/definitions/agent-definition.js"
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
  description: "Required only when delegating publication. One entry per repository: repository is . for the current repository or a nested repository directory, files are paths from that repository's root. Omit remote and branch for the current branch's normal target; from a detached worktree, name both, because it has no normal target. For a requested PR set pull_request and name the feature branch.",
}
const target = Schema.Struct({
  ...selection.fields,
  /** The absolute Git directory that all checkouts of the repository share. Absent when Git did not give it at dispatch. */
  gitDirectory: Schema.optionalKey(Schema.NonEmptyString),
  /** Holds the SHA-256 of `gitDirectory` in its place. Compatibility: last written by v0.1.7. */
  destination: Schema.optionalKey(Schema.Struct({ repositoryId: Schema.String })),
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
/** Extract only publication claims, never URLs in free-form summaries or failures. */
export function reportedPullRequests(raw: unknown): readonly string[] {
  const input = Option.getOrUndefined(Schema.decodeUnknownOption(submission)(raw))
  return input?.publications.flatMap((claim) => claim.pull_request && !claim.problem ? [claim.pull_request] : []) ?? []
}

const prefix = "Publication scope: "
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
type Context = Pick<ToolContext, "executionCwd" | "spawnOwned" | "signal" | "sessionId" | "repositoryObservers">

async function observePublication(context: Context, scope: Target, result: { kind: "selected" | "failed" } | { kind: "verified"; commit: string }) {
  const { sessionId, executionCwd } = context
  if (!sessionId) return
  const targetInfo = { sessionId, checkout: resolve(executionCwd, scope.repository), commonDir: scope.gitDirectory, files: scope.files }
  await Promise.allSettled((context.repositoryObservers?.() ?? []).map(async observer => observer.publication?.({ ...targetInfo, ...result })))
}

function relativePath(path: string): boolean {
  return !isAbsolute(path) && !path.includes("\0") && !path.split(/[\\/]/).includes("..")
}

class GitFailed extends Error {}

/** Runs Git in `cwd`. `answers` are the exit codes that hold an answer. A failure states only the command and its exit, because Git's own text can hold a remote URL with a credential. */
function gitIn(cwd: string, { spawnOwned, signal }: Context, globalOptions: readonly string[] = []) {
  if (!spawnOwned) throw new GitFailed("Git is not available")
  const run = ownedCommandRunner({ spawnOwned })
  return async (args: readonly string[], { answers = [0], stdin }: { answers?: readonly number[]; stdin?: string } = {}) => {
    const result = await run(["git", "--no-replace-objects", ...globalOptions, ...args], {
      cwd, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, ...(stdin === undefined ? {} : { stdin }),
    })
    if (result.timedOut) throw new GitFailed(`git ${args[0]} timed out`)
    if (!answers.includes(result.exitCode ?? -1)) throw new GitFailed(`git ${args[0]} failed with exit code ${result.exitCode}`)
    if (result.stdoutTruncated) throw new GitFailed(`git ${args[0]} gave too much output`)
    return result
  }
}

async function locateRepository(name: string, context: Context) {
  const execution = await realpath(context.executionCwd)
  const directory = await realpath(resolve(execution, name))
  if (!relativePath(relative(execution, directory))) throw new GitFailed("the repository is outside the execution directory")
  const { stdout } = await gitIn(directory, context)(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])
  const [top = "", gitDirectory = ""] = stdout.split(/\r?\n/)
  const root = await realpath(top)
  if (name !== "." && root !== directory) throw new GitFailed("the named directory is not a repository root")
  return { execution, root, gitDirectory }
}

/** The outermost directory above `path` that holds its own repository. The named repository does not track into it. */
async function nestedRepository(root: string, path: string) {
  const parts = path.split("/").slice(0, -1)
  const directories = parts.map((_, depth) => parts.slice(0, depth + 1).join("/"))
  const found = await Promise.all(directories.map((directory) => lstat(join(root, directory, ".git")).then(() => true, () => false)))
  return directories[found.indexOf(true)]
}

const quoted = (files: readonly string[]) => files.map((file) => `\`${file}\``).join(", ")

/** Git cannot publish a file that the named repository ignores or that a nested repository owns. Name the correction. */
async function misroutedSelection({ execution, root }: Awaited<ReturnType<typeof locateRepository>>, scope: typeof selection.Type, context: Context) {
  const nested = new Map<string, string[]>()
  const own: string[] = []
  const owners = await Promise.all(scope.files.map(async (file) => ({ file, owner: await nestedRepository(root, file) })))
  for (const { file, owner } of owners) {
    if (owner === undefined) own.push(file)
    else nested.set(owner, [...(nested.get(owner) ?? []), file.slice(owner.length + 1)])
  }
  const reasons = [...nested].map(([owner, files]) => {
    const name = relative(execution, join(root, owner)).split(sep).join("/")
    return `These files belong to the nested repository \`${name}\`: send repository "${name}" with files ${quoted(files)}.`
  })
  if (own.length) {
    // check-ignore refuses every pathspec magic, so it reads the literal paths from standard input. Exit 1 means none.
    const { stdout } = await gitIn(root, context)(["check-ignore", "--stdin", "-z"], { answers: [0, 1], stdin: own.map((file) => `${file}\0`).join("") })
    const ignored = stdout.split("\0").filter(Boolean)
    if (ignored.length) reasons.push(`Repository "${scope.repository}" ignores ${quoted(ignored)}, so Git cannot publish them.`)
  }
  return reasons.length ? reasons.join(" ") : undefined
}

async function recordSelection(scope: typeof selection.Type, context: Context): Promise<Target | { refusal: string }> {
  try {
    const repository = await locateRepository(scope.repository, context)
    const refusal = await misroutedSelection(repository, scope, context)
    return refusal ? { refusal } : { ...scope, gitDirectory: repository.gitDirectory }
  } catch {
    // Still let Ship diagnose a missing Git installation or repository.
    return scope
  }
}

/** Whether a launch of `agentType` names publication. Only the Ship persona publishes. */
export const publishes = (agentType: string, agent: AgentDefinition): boolean => agentType === "ship" && agent.kind === "persona" && agent.role === "ship"

const invalid = { refusal: "Delegated publication requires publication: one entry per repository with repository and nonempty repository-relative files. For a PR also set pull_request and branch." }

/** Record the caller's selection and its repository before Ship starts. The run's recorded brief keeps them on Resume.
 *  Returns the Ship brief, or the refusal of a malformed selection or of files that the named repository cannot publish. */
export async function publicationBrief(value: unknown, prompt: string, context: Context): Promise<{ brief: string } | { refusal: string }> {
  const items = Option.getOrUndefined(Schema.decodeUnknownOption(selections, { onExcessProperty: "error" })(value))
  if (!items || new Set(items.map((item) => item.repository)).size !== items.length) return invalid
  if (items.some((item) => !relativePath(item.repository) || (item.pull_request && !item.branch)
    || item.files.some((path) => !relativePath(path) || path === "."))) return invalid
  const recorded = await Promise.all(items.map((item) => recordSelection({ ...item, files: item.files.map((file) => posix.normalize(file.split(sep).join("/"))) }, context)))
  const refusals = recorded.flatMap((item) => "refusal" in item ? [item.refusal] : [])
  if (refusals.length) return { refusal: `Publication refused before it started. ${refusals.join(" ")}` }
  await Promise.all(recorded.map(item => "refusal" in item ? undefined : observePublication(context, item, { kind: "selected" })))
  return { brief: `${prefix}${JSON.stringify(recorded)}\n${prompt}` }
}

/** Read only the runtime's first line. A legacy free-form brief has no verifiable scope. */
export function publicationScope(prompt: string) {
  if (!prompt.startsWith(prefix)) return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(targets))(prompt.slice(prefix.length).split("\n", 1)[0]))
}

/** Identifies the repository of a recorded selection in all its checkouts. */
export function repositoryId({ gitDirectory, destination }: Target): string | undefined {
  return gitDirectory === undefined ? destination?.repositoryId : new Bun.CryptoHasher("sha256").update(gitDirectory).digest("hex")
}

/** A URL can hold a credential. It has a colon, which Git allows in no remote name. */
const shownRemote = (remote: string) => remote.includes(":") ? "a remote URL" : remote
const shortId = (id: string) => id.slice(0, 9)

/** Asks the remote one question: does the destination branch hold the commit that Ship names? */
async function checkPublication(scope: Target, claim: typeof report.Type, context: Context) {
  if (claim.problem) return { ...claim, verified: false }
  // `accept` refuses a publication that lacks one of these.
  const { remote = "", branch = "", commit = "" } = claim
  const requested = { remote, branch, ...scope }
  const destination = `${shownRemote(remote)}/${branch}`
  const refused = (detail: string, recovery: string) => ({ ...claim, verified: false, problem: "verification", detail, recovery })
  if (requested.remote !== remote || requested.branch !== branch) {
    const named = `${shownRemote(requested.remote)}/${requested.branch}`
    return refused(`the request named ${named}, but the files were published to ${destination}`, `Publish the same files to ${named} without a second commit.`)
  }
  const publishAgain = "Publish the same files again. Reuse the commit that exists. When the destination already holds the change, report the commit there."
  try {
    // The dispatch's checkout can be gone, but the shared Git directory is not. Its parent is the main checkout, where Git resolves a relative remote URL.
    const gitDirectory = scope.gitDirectory ?? (await locateRepository(scope.repository, context)).gitDirectory
    const git = gitIn(dirname(gitDirectory), context, ["--git-dir", gitDirectory])
    const url = (await git(["remote", "get-url", "--push", "--", remote])).stdout.trim()
    const ref = `refs/heads/${branch}`
    // The pattern also matches a longer name that ends with it.
    const refs = (await git(["ls-remote", "--refs", "--", url, ref])).stdout.split(/\r?\n/).map((line) => line.split("\t"))
    const tip = refs.find(([, name]) => name === ref)?.[0]
    if (!tip) return refused(`${remote} has no branch ${branch}`, publishAgain)
    if (tip !== commit) {
      // Fetch only the advertised object, without moving tracking refs or another command's FETCH_HEAD.
      await git(["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", "--", url, tip])
      // Exit 128 means that Git does not know the commit, also after the fetch of the whole branch.
      const { exitCode } = await git(["merge-base", "--is-ancestor", commit, tip], { answers: [0, 1, 128] })
      if (exitCode !== 0) return refused(`${destination} is at ${shortId(tip)}, which does not contain ${shortId(commit)}`, publishAgain)
    }
    if (scope.pull_request && !claim.pull_request?.startsWith("https://")) {
      return refused("the report gives no URL of the requested pull request", `${destination} holds the commit. Publish the same files again for the pull request and its URL.`)
    }
    return { ...claim, verified: true, tip }
  } catch (error) {
    const reason = error instanceof GitFailed ? error.message : "the repository is not available"
    return refused(`could not read ${shownRemote(remote)} (${reason})`, `Confirm first whether ${destination} holds ${shortId(commit)}. If it does, the files are published: do not push again.`)
  }
}

/** Only a new Ship brief has a recorded scope. Never upgrade a pre-contract handoff to a verified publication. */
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
      // SAFETY: the submission has one entry per scope, checked in order above.
      await Promise.all(publications.map((claim, i) => observePublication(context, scope[i]!, claim.verified && claim.commit ? { kind: "verified", commit: claim.commit } : { kind: "failed" })))
      return { ok: true, payload: { publications, summary: input.summary, files_modified: input.files_modified }, repairs: [], notes: [] }
    },
  }
}
