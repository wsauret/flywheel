import { Option, Schema } from "effect"
import { shellPathKey, type ShellEnvironment } from "../../agent-runtime/tools/bash/shell-environment.js"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../infra/owned-command.js"
import type { GithubChecks, GithubEmptyReason, GithubPullRequest, GithubReading } from "../../../protocol/modules/github-status.js"

const GIT_TIMEOUT_MS = 5_000
const GH_TIMEOUT_MS = 20_000

/** gh exits with this code when it holds no login for the host. */
const GH_SIGNED_OUT_EXIT = 4

/** One page of a commit's checks. They are counted from `contexts`, because the
 *  rollup's own `state` reported success for a commit with failed checks. */
const CHECKS = `statusCheckRollup{contexts(first:100,after:$endCursor){
  pageInfo{hasNextPage endCursor}
  nodes{
    __typename
    ... on CheckRun{name status conclusion startedAt checkSuite{workflowRun{event workflow{name}}}}
    ... on StatusContext{context state}
  }
}}`

/** What GitHub knows about a pushed branch, asked in one request. Checks of a
 *  fork's branch can be in the fork, in the repository that it is a fork of,
 *  or in both, so both are asked. The open pull requests hang on the branch
 *  itself, so another fork's branch with the same name cannot give one. A
 *  merged one often has no branch any more, so it is found through the commit. */
const BRANCH_QUERY = `query($owner:String!,$name:String!,$oid:GitObjectID!,$ref:String!,$endCursor:String){
  repository(owner:$owner,name:$name){
    ...Holder
    ref(qualifiedName:$ref){associatedPullRequests(states:OPEN,first:20,orderBy:{field:CREATED_AT,direction:DESC}){nodes{...Pull}}}
    parent{...Holder}
  }
}
fragment Holder on Repository{url object(oid:$oid){... on Commit{${CHECKS} associatedPullRequests(first:20){nodes{...Pull}}}}}
fragment Pull on PullRequest{number state isDraft reviewDecision headRefName headRefOid headRepository{url} baseRepository{url}}`

/** The later pages of one repository's checks, which `gh --paginate` follows
 *  through `$endCursor`. It can follow only one list, so each repository with
 *  more than 100 checks gets its own request. */
const MORE_CHECKS_QUERY = `query($url:URI!,$oid:GitObjectID!,$endCursor:String){
  resource(url:$url){... on Repository{object(oid:$oid){... on Commit{${CHECKS}}}}}
}`

const CheckSchema = Schema.Union([
  Schema.Struct({
    __typename: Schema.Literal("CheckRun"),
    name: Schema.String,
    status: Schema.String,
    conclusion: Schema.NullOr(Schema.String),
    startedAt: Schema.NullOr(Schema.String),
    checkSuite: Schema.NullOr(Schema.Struct({
      workflowRun: Schema.NullOr(Schema.Struct({ event: Schema.String, workflow: Schema.Struct({ name: Schema.String }) })),
    })),
  }),
  Schema.Struct({ __typename: Schema.Literal("StatusContext"), context: Schema.String, state: Schema.String }),
])
type Check = typeof CheckSchema.Type

const RollupSchema = Schema.Struct({ contexts: Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
  nodes: Schema.Array(CheckSchema),
}) })

const PullRequestNodeSchema = Schema.Struct({
  number: Schema.Int,
  state: Schema.Literals(["OPEN", "MERGED", "CLOSED"]),
  isDraft: Schema.Boolean,
  reviewDecision: Schema.NullOr(Schema.String),
  headRefName: Schema.String,
  headRefOid: Schema.String,
  /** Null once the fork that it came from is deleted. */
  headRepository: Schema.NullOr(Schema.Struct({ url: Schema.String })),
  baseRepository: Schema.NullOr(Schema.Struct({ url: Schema.String })),
})
const PullRequestsSchema = Schema.Struct({ nodes: Schema.Array(PullRequestNodeSchema) })

const HolderSchema = Schema.Struct({
  url: Schema.String,
  /** Null for a commit that GitHub does not hold. */
  object: Schema.NullOr(Schema.Struct({ statusCheckRollup: Schema.NullOr(RollupSchema), associatedPullRequests: PullRequestsSchema })),
})
/** A repository that can hold checks and pull requests of the commit. */
type Holder = typeof HolderSchema.Type

const PushedRepositorySchema = Schema.Struct({
  ...HolderSchema.fields,
  /** Null for a branch that GitHub no longer has. */
  ref: Schema.NullOr(Schema.Struct({ associatedPullRequests: PullRequestsSchema })),
  /** The repository that this one is a fork of. */
  parent: Schema.NullOr(HolderSchema),
})
type PushedRepository = typeof PushedRepositorySchema.Type

const decodeBranch = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  data: Schema.Struct({ repository: PushedRepositorySchema }),
})))

const decodeMoreChecks = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  data: Schema.Struct({ resource: Schema.Struct({ object: Schema.Struct({ statusCheckRollup: RollupSchema }) }) }),
})))

/** One reading of a branch, with the evidence that its record states. */
export interface BranchAnswer {
  readonly reading: GithubReading
  /** The last command's exit, for a reading that a command's failure explains. */
  readonly exitCode?: number | null
  readonly timedOut?: boolean
}

export type BranchReader = (directory: string, branch: string, signal: AbortSignal) => Promise<BranchAnswer>

const empty = (reason: GithubEmptyReason, result?: OwnedCommandResult): BranchAnswer =>
  ({ reading: { kind: "empty", reason }, ...(result === undefined ? {} : { exitCode: result.exitCode, timedOut: result.timedOut }) })

/** Reads what GitHub knows about the last pushed commit of a branch: the
 *  commit and its remote from the checkout's own refs, and then one request
 *  to GitHub about that remote's repository. */
export function createBranchReader(deps: {
  readonly run: OwnedCommandRunner
  /** The PATH that the person's own shell commands get, read per call because
   *  the login shell's probe settles after the service starts. */
  readonly loginShellPath: () => string | undefined
  readonly which?: (program: string, path: string | undefined) => string | null
}): BranchReader {
  const which = deps.which ?? ((program, path) => Bun.which(program, path === undefined ? {} : { PATH: path }))
  return async (directory, branch, signal) => {
    const env: ShellEnvironment = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" }
    const pathKey = shellPathKey(env, process.platform)
    const path = deps.loginShellPath() ?? env[pathKey]
    env[pathKey] = path
    const gitProgram = which("git", path)
    if (gitProgram === null) return empty("failed")
    const git = (...args: string[]) => deps.run([gitProgram, ...args], { cwd: directory, env, signal, timeoutMs: GIT_TIMEOUT_MS })

    const refs = await git("for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream:remotename)", `refs/heads/${branch}`, `refs/remotes/*/${branch}`)
    if (refs.exitCode !== 0) return empty("failed", refs)
    const remotes = await git("remote")
    if (remotes.exitCode !== 0) return empty("failed", remotes)
    const remoteNames = remotes.stdout.split("\n").filter((name) => name !== "")
    if (remoteNames.length === 0) return empty("no-github-remote")

    const ghProgram = which("gh", path)
    if (ghProgram === null) return empty("gh-missing")
    const pushed = pushedCommit(refs.stdout, branch)
    const ghEnv = { ...env, ...baseRemote(remoteNames, pushed?.remote) }
    const gh = (...args: string[]) => deps.run([ghProgram, ...args], { cwd: directory, env: ghEnv, signal, timeoutMs: GH_TIMEOUT_MS })

    // This names the chosen remote's repository without a request. It fails
    // when no remote is on a host that gh knows, and names nothing when only
    // the chosen one is not, where gh would ask about another remote.
    const known = await gh("repo", "set-default", "--view")
    if (known.exitCode !== 0) return failureOf(known)
    if (pushed === undefined) return empty("not-pushed")
    if (known.stdout.trim() === "") return empty("no-github-remote")

    const { oid } = pushed
    const asked = await gh("api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `oid=${oid}`, "-f", `ref=refs/heads/${branch}`, "-f", `query=${BRANCH_QUERY}`)
    if (asked.exitCode !== 0) return failureOf(asked)
    const repository = Option.getOrUndefined(decodeBranch(asked.stdout))?.data.repository
    if (repository === undefined) return empty("failed", asked)
    if (repository.object === null) return empty("not-pushed")

    const holders: readonly Holder[] = repository.parent === null ? [repository] : [repository, repository.parent]
    const checks: HeldCheck[] = []
    for (const { url, object } of holders) {
      const first = object?.statusCheckRollup?.contexts
      if (first === undefined) continue
      const pages = [first]
      if (first.pageInfo.hasNextPage) {
        const more = await gh("api", "graphql", "--paginate", "-f", `url=${url}`, "-f", `oid=${oid}`, "-f", `endCursor=${first.pageInfo.endCursor}`, "-f", `query=${MORE_CHECKS_QUERY}`, "--jq", "tojson")
        if (more.exitCode !== 0) return failureOf(more)
        for (const line of more.stdout.trim().split("\n")) {
          const page = Option.getOrUndefined(decodeMoreChecks(line))?.data.resource.object.statusCheckRollup.contexts
          if (page === undefined) return empty("failed", more)
          pages.push(page)
        }
      }
      for (const { nodes } of pages) checks.push(...nodes.map((check) => ({ check, repository: url })))
    }
    return { reading: { kind: "commit", pullRequest: pullRequestOf(repository, holders, oid, branch), checks: countChecks(checks, oid) } }
  }
}

/** Git's settings that make gh take `chosen` for the repository, in place of
 *  its own order of remote names and of the person's `gh repo set-default`. */
function baseRemote(remotes: readonly string[], chosen: string | undefined): ShellEnvironment {
  const env: ShellEnvironment = { GIT_CONFIG_COUNT: `${remotes.length}` }
  for (const [index, remote] of remotes.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = `remote.${remote}.gh-resolved`
    env[`GIT_CONFIG_VALUE_${index}`] = remote === chosen ? "base" : ""
  }
  return env
}

function failureOf(result: OwnedCommandResult): BranchAnswer {
  const { exitCode, stderr, timedOut } = result
  if (timedOut) return empty("failed", result)
  if (exitCode === GH_SIGNED_OUT_EXIT || stderr.includes("(HTTP 401)")) return empty("signed-out", result)
  if (stderr.includes("no git remotes found") || stderr.includes("none of the git remotes configured for this repository point to a known GitHub host")) return empty("no-github-remote", result)
  return empty("failed", result)
}

/** The last commit that this checkout knows to be pushed to a remote branch
 *  with the same name: on the remote that the branch tracks, else on origin,
 *  else on any other. A tracked branch with another name never counts,
 *  because Git also records the base of a new branch as its upstream. */
function pushedCommit(refs: string, branch: string): { readonly remote: string; readonly oid: string } | undefined {
  let tracked: string | undefined
  const pushed = new Map<string, string>()
  for (const line of refs.split("\n")) {
    const [ref = "", oid = "", remote = ""] = line.split("\0")
    if (ref === `refs/heads/${branch}`) tracked = remote
    else if (ref.endsWith(`/${branch}`)) pushed.set(ref.slice("refs/remotes/".length, -(branch.length + 1)), oid)
  }
  for (const remote of [tracked, "origin", ...pushed.keys()]) {
    const oid = remote === undefined ? undefined : pushed.get(remote)
    if (remote !== undefined && oid !== undefined) return { remote, oid }
  }
  return undefined
}

/** A repository's address, which every link starts with, so that no other
 *  text in GitHub's answer can choose where a link leads. */
function httpsAddress(url: string): string | undefined {
  const parsed = URL.parse(url)
  return parsed?.protocol === "https:" ? `${parsed.origin}${parsed.pathname}` : undefined
}

/** The pull request whose head is the pushed branch. The branch can also have
 *  open ones into unrelated forks, and the commit also lists those of other
 *  branches that it is in. A merged one must end at the commit, because later
 *  commits on the branch are not part of it. */
function pullRequestOf({ url, ref }: PushedRepository, holders: readonly Holder[], oid: string, branch: string): GithubPullRequest | null {
  const found = ref?.associatedPullRequests.nodes.find(({ baseRepository }) => holders.some((holder) => holder.url === baseRepository?.url))
    ?? holders.flatMap(({ object }) => object?.associatedPullRequests.nodes ?? [])
      .find((pull) => pull.state === "MERGED" && pull.headRefOid === oid && pull.headRefName === branch && pull.headRepository?.url === url)
  if (found === undefined) return null
  const { number, state, isDraft, reviewDecision, baseRepository } = found
  const repository = baseRepository === null ? undefined : httpsAddress(baseRepository.url)
  return {
    number,
    state: state === "MERGED" ? "merged" : isDraft ? "draft" : "open",
    review: reviewDecision === "APPROVED" ? "approved" : reviewDecision === "CHANGES_REQUESTED" ? "changes-requested" : null,
    ...(repository === undefined ? {} : { url: `${repository}/pull/${number}` }),
  }
}

/** A check, with the address of the repository that ran it. */
interface HeldCheck { readonly check: Check; readonly repository: string }

/** Counts the newest run of each check. Any failure is failed, else any
 *  unfinished check is running, else all passed. The link leads to a
 *  repository with a check in that state. */
function countChecks(checks: readonly HeldCheck[], oid: string): GithubChecks | null {
  const newest = new Map<string, HeldCheck>()
  for (const held of checks) {
    const key = checkKey(held)
    const earlier = newest.get(key)
    if (earlier === undefined || startOf(held.check) >= startOf(earlier.check)) newest.set(key, held)
  }
  if (newest.size === 0) return null
  const results = [...newest.values()].map(({ check, repository }) => ({ state: checkState(check), repository }))
  const state = (["failed", "running"] as const).find((candidate) => results.some((result) => result.state === candidate)) ?? "passed"
  const inState = results.filter((result) => result.state === state)
  const repository = inState[0] === undefined ? undefined : httpsAddress(inState[0].repository)
  return { state, count: inState.length, total: results.length, ...(repository === undefined ? {} : { url: `${repository}/commit/${oid}/checks` }) }
}

/** Two workflows can each have a check with the same name, one workflow can
 *  run for two events, and a fork runs the workflows of its parent, so a name
 *  alone would let one hide the other. */
function checkKey({ check, repository }: HeldCheck): string {
  if (check.__typename === "StatusContext") return JSON.stringify([repository, check.context])
  const run = check.checkSuite?.workflowRun
  return JSON.stringify([repository, check.name, run?.workflow.name ?? null, run?.event ?? null])
}

/** A run with no start time still waits, so it is newer than any that started. */
function startOf(check: Check): number {
  return check.__typename === "CheckRun" && check.startedAt !== null ? Date.parse(check.startedAt) : Infinity
}

function checkState(check: Check): GithubChecks["state"] {
  const result = check.__typename === "StatusContext" ? check.state : check.status === "COMPLETED" ? check.conclusion : null
  switch (result) {
    case "SUCCESS":
    case "NEUTRAL":
    case "SKIPPED": return "passed"
    case "ERROR":
    case "FAILURE":
    case "CANCELLED":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE": return "failed"
    default: return "running"
  }
}
