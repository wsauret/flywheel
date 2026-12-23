import { describe, expect, test } from "bun:test"
import type { OwnedCommandResult } from "../../../../../src/infra/owned-command.js"
import { createBranchReader } from "../../../../../src/orchestration/modules/github-status/branch-reading.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../../helpers/owned-command-fake.js"

const REPOSITORY = "https://github.com/acme/app"
const FORK = "https://github.com/me/app"
const HEAD = "a".repeat(40)
const OTHER = "b".repeat(40)

/** One line of `git for-each-ref` in the format the reader asks for. */
const ref = (name: string, oid = HEAD, upstreamRemote = "") => `${name}\0${oid}\0${upstreamRemote}\n`

const run = (name: string, conclusion: string | null, fields: { readonly startedAt?: string | null; readonly workflow?: string; readonly event?: string } = {}) => ({
  __typename: "CheckRun", name, conclusion, status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  startedAt: fields.startedAt === undefined ? "2026-12-22T07:54:20Z" : fields.startedAt,
  checkSuite: { workflowRun: { event: fields.event ?? "push", workflow: { name: fields.workflow ?? "ci" } } },
})
const pull = (fields: { readonly [key: string]: unknown } = {}) =>
  ({ number: 5401, state: "OPEN", isDraft: false, reviewDecision: null, headRefName: "feature", headRefOid: HEAD, headRepository: { url: REPOSITORY }, baseRepository: { url: REPOSITORY }, ...fields })

interface Held { readonly url?: string; readonly checks?: readonly unknown[] | null; readonly nextPage?: string; readonly ofCommit?: readonly unknown[] }

const rollup = ({ checks = null, nextPage }: Held) =>
  checks === null ? null : { contexts: { pageInfo: { hasNextPage: nextPage !== undefined, endCursor: nextPage ?? null }, nodes: checks } }
const held = (fields: Held) => ({ url: fields.url ?? REPOSITORY, object: { statusCheckRollup: rollup(fields), associatedPullRequests: { nodes: fields.ofCommit ?? [] } } })

/** What GitHub answers about the pushed repository, the pull requests that are open from the branch, and the repository that it is a fork of. */
const answered = (repository: Held & { readonly open?: readonly unknown[]; readonly parent?: Held } = {}) =>
  JSON.stringify({ data: { repository: { ...held(repository), ref: repository.open === undefined ? null : { associatedPullRequests: { nodes: repository.open } }, parent: repository.parent === undefined ? null : held(repository.parent) } } })
const nextPage = (checks: readonly unknown[]) => `${JSON.stringify({ data: { resource: { object: { statusCheckRollup: rollup({ checks }) } } } })}\n`

const failure = (exitCode: number, stderr: string): OwnedCommandResult => ({ ...ownedCommandResult("", exitCode), stderr })
const NO_GITHUB_REMOTE = failure(1, "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`")

/** Reads `branch` in a checkout whose refs and remotes these are. `known` is
 *  how gh names the repository of the chosen remote, `github` answers the
 *  request about the commit, and `rest` answers the one for more checks. */
async function reading(input: {
  readonly refs?: string; readonly remotes?: string; readonly known?: OwnedCommandResult; readonly branch?: string; readonly gh?: boolean
  readonly github?: string | OwnedCommandResult; readonly rest?: string | OwnedCommandResult
} = {}) {
  const { branch = "feature", refs = ref(`refs/heads/${branch}`) + ref(`refs/remotes/origin/${branch}`), remotes = "origin\n", known = ownedCommandResult("acme/app\n"), github = answered(), rest = "" } = input
  const { run: launch, calls } = fakeOwnedCommandRunner(async ([program, subcommand, ...args]) => {
    if (program !== "/bin/gh") return ownedCommandResult(subcommand === "remote" ? remotes : refs)
    if (subcommand !== "api") return known
    const answer = args.includes("--paginate") ? rest : github
    return typeof answer === "string" ? ownedCommandResult(answer) : answer
  })
  const read = createBranchReader({
    run: launch, loginShellPath: () => "/login/path",
    which: (program, path) => path !== "/login/path" || (program === "gh" && input.gh === false) ? null : `/bin/${program}`,
  })
  const answer = await read("/repo", branch, new AbortController().signal)
  const requests = calls.filter(({ command }) => command[1] === "api")
  const [asked] = requests
  return { answer, reading: answer.reading, asked, requests, chosen: chosenRemote(asked?.options?.env), oid: asked?.command.find((argument) => argument.startsWith("oid="))?.slice(4) }
}

/** The remote whose repository gh takes, which Git's configuration names, or undefined when it names none or more than one. */
function chosenRemote(env: { readonly [name: string]: string | undefined } = {}): string | undefined {
  const chosen = Array.from({ length: Number(env["GIT_CONFIG_COUNT"] ?? 0) }, (_, index) => index).filter((index) => env[`GIT_CONFIG_VALUE_${index}`] === "base")
  return chosen.length === 1 ? env[`GIT_CONFIG_KEY_${chosen[0]}`]?.match(/^remote\.(.+)\.gh-resolved$/)?.[1] : undefined
}

async function commitReading(github: string, rest?: string) {
  const { reading: read, ...others } = await reading({ github, ...(rest === undefined ? {} : { rest }) })
  if (read.kind !== "commit") throw new Error(`No commit reading: ${read.reason}`)
  return { ...others, ...read }
}

describe("the pushed commit of a branch", () => {
  test("a branch that tracks its base and was never pushed is not pushed, and GitHub is not asked", async () => {
    const { reading: read, asked } = await reading({ refs: ref("refs/heads/feature", HEAD, "origin") })
    expect(read).toEqual({ kind: "empty", reason: "not-pushed" })
    expect(asked).toBeUndefined()
  })

  test.each([
    ["pushed without tracking, while it tracks its base", "feature", "origin", ref("refs/heads/feature", OTHER, "origin") + ref("refs/remotes/origin/feature")],
    ["pushed to origin, while it tracks a base on another remote", "feature", "origin", ref("refs/heads/feature", OTHER, "upstream") + ref("refs/remotes/origin/feature") + ref("refs/remotes/backup/feature", OTHER)],
    ["main, which tracks itself", "main", "origin", ref("refs/heads/main", OTHER, "origin") + ref("refs/remotes/origin/main")],
    ["on the tracked remote before origin", "main", "upstream", ref("refs/heads/main", OTHER, "upstream") + ref("refs/remotes/origin/main", OTHER) + ref("refs/remotes/upstream/main")],
    ["on a remote that is neither tracked nor origin", "feat/x", "fork", ref("refs/heads/feat/x", OTHER) + ref("refs/remotes/fork/feat/x")],
  ])("%s, is the remote branch with the same name, and GitHub is asked about that remote's repository", async (_case, branch, remote, refs) => {
    const { oid, chosen } = await reading({ branch, refs, remotes: "backup\nfork\norigin\nupstream\n" })
    expect({ oid, chosen }).toEqual({ oid: HEAD, chosen: remote })
  })

  test("a checkout with no GitHub remote says so, also before the first push, and GitHub is not asked", async () => {
    const neverPushed = ref("refs/heads/feature")
    const gitlabBesideGithub = { remotes: "origin\nupstream\n", known: failure(0, "X No default remote repository has been set.") }
    for (const checkout of [{ refs: neverPushed, remotes: "" }, { refs: neverPushed, known: NO_GITHUB_REMOTE }, { known: NO_GITHUB_REMOTE }, gitlabBesideGithub]) {
      const { reading: read, asked } = await reading(checkout)
      expect(read).toEqual({ kind: "empty", reason: "no-github-remote" })
      expect(asked).toBeUndefined()
    }
    expect((await reading({ ...gitlabBesideGithub, refs: neverPushed })).reading).toEqual({ kind: "empty", reason: "not-pushed" })
  })

  test("a commit that GitHub does not hold is not pushed", async () => {
    expect((await reading({ github: JSON.stringify({ data: { repository: { url: REPOSITORY, object: null, ref: null, parent: null } } }) })).reading).toEqual({ kind: "empty", reason: "not-pushed" })
  })
})

describe("the pull request of a branch", () => {
  const pullRequest = async (github: Parameters<typeof answered>[0]) => (await commitReading(answered(github))).pullRequest

  test("states its number, state, review, and page", async () => {
    const url = `${REPOSITORY}/pull/5401`
    expect(await pullRequest({ open: [pull({ reviewDecision: "APPROVED" })] })).toEqual({ number: 5401, state: "open", review: "approved", url })
    expect(await pullRequest({ open: [pull({ isDraft: true, reviewDecision: "CHANGES_REQUESTED" })] })).toEqual({ number: 5401, state: "draft", review: "changes-requested", url })
    expect(await pullRequest({ ofCommit: [pull({ state: "MERGED", reviewDecision: "REVIEW_REQUIRED" })] })).toEqual({ number: 5401, state: "merged", review: null, url })
  })

  test("an open one wins over a merged one, also when it is far ahead of the checkout's last fetch", async () => {
    expect(await pullRequest({ open: [pull({ number: 2, headRefOid: OTHER })], ofCommit: [pull({ number: 1, state: "MERGED" })] })).toMatchObject({ number: 2, state: "open" })
  })

  test("a fork's one is in the repository that it is a fork of, and one into an unrelated repository is none", async () => {
    const fork = { url: FORK, parent: {} }
    const ours = pull({ headRepository: { url: FORK } })
    const unrelated = pull({ number: 7, headRepository: { url: FORK }, baseRepository: { url: "https://github.com/else/app" } })
    expect(await pullRequest({ ...fork, open: [unrelated, ours] })).toEqual({ number: 5401, state: "open", review: null, url: `${REPOSITORY}/pull/5401` })
    expect(await pullRequest({ ...fork, open: [unrelated] })).toBeNull()
    expect(await pullRequest({ url: FORK, parent: { ofCommit: [{ ...ours, state: "MERGED" }] } })).toMatchObject({ number: 5401, state: "merged" })
  })

  test("a merged one of another fork, of another branch, or that ended before the pushed commit is none", async () => {
    for (const other of [{ headRepository: { url: FORK } }, { headRepository: null }, { headRefName: "topic" }, { headRefOid: OTHER }]) {
      expect(await pullRequest({ ofCommit: [pull({ state: "MERGED", ...other })] })).toBeNull()
    }
    expect(await pullRequest({ ofCommit: [pull({ state: "CLOSED" })] })).toBeNull()
  })

  test("only an https repository address becomes a link", async () => {
    for (const url of ["http://github.example/acme/app", "data:text/html,app"]) {
      expect(await pullRequest({ url, open: [pull({ baseRepository: { url } })] })).toEqual({ number: 5401, state: "open", review: null })
    }
  })
})

describe("the checks of a commit", () => {
  const checksOf = async (github: Parameters<typeof answered>[0]) => (await commitReading(answered(github))).checks
  const checks = (nodes: readonly unknown[] | null) => checksOf({ checks: nodes })
  const url = `${REPOSITORY}/commit/${HEAD}/checks`

  test("are failed when any failed, else running when any still runs, else passed, with no pull request", async () => {
    expect(await checks([run("a", "SUCCESS"), run("b", null), run("c", "FAILURE")])).toEqual({ state: "failed", count: 1, total: 3, url })
    expect(await checks([run("a", "SUCCESS"), run("b", null)])).toEqual({ state: "running", count: 1, total: 2, url })
    expect(await checks([run("a", "SUCCESS"), run("b", "SKIPPED"), { __typename: "StatusContext", context: "deploy", state: "SUCCESS" }])).toEqual({ state: "passed", count: 3, total: 3, url })
    expect(await checks([{ __typename: "StatusContext", context: "deploy", state: "PENDING" }])).toMatchObject({ state: "running" })
    expect(await checks(null)).toBeNull()
  })

  test("count the newest run of each check, and a run that waits to start is the newest", async () => {
    const old = run("test", "FAILURE", { startedAt: "2026-12-22T07:00:00Z" })
    const rerun = run("test", "SUCCESS", { startedAt: "2026-12-22T08:00:00Z" })
    expect(await checks([rerun, old])).toMatchObject({ state: "passed", total: 1 })
    expect(await checks([run("test", null, { startedAt: null }), rerun])).toMatchObject({ state: "running", total: 1 })
  })

  test("keep the checks of two workflows apart when their names are equal", async () => {
    const later = "2026-12-22T08:00:00Z"
    expect(await checks([run("test", "FAILURE", { workflow: "linux" }), run("test", "SUCCESS", { workflow: "windows", startedAt: later })])).toMatchObject({ state: "failed", total: 2 })
  })

  test("of a fork are those in the fork and in the repository that it is a fork of, and the link leads to where they are", async () => {
    const inFork = `${FORK}/commit/${HEAD}/checks`
    expect(await checksOf({ url: FORK, checks: [run("a", "SUCCESS")], parent: {} })).toEqual({ state: "passed", count: 1, total: 1, url: inFork })
    expect(await checksOf({ url: FORK, parent: { checks: [run("a", "SUCCESS")] } })).toEqual({ state: "passed", count: 1, total: 1, url })
    expect(await checksOf({ url: FORK, checks: [run("a", "SUCCESS")], parent: { checks: [run("a", "FAILURE"), run("b", "SUCCESS")] } })).toEqual({ state: "failed", count: 1, total: 3, url })
  })

  test("include every page, which only a repository with more checks than one page holds is asked for", async () => {
    const long = await commitReading(answered({ url: FORK, checks: [run("a", "SUCCESS")], parent: { checks: [run("b", "SUCCESS")], nextPage: "NEXT" } }), nextPage([run("c", "SUCCESS")]) + nextPage([run("d", "FAILURE")]))
    expect(long.checks).toMatchObject({ state: "failed", count: 1, total: 4 })
    expect(long.requests.slice(1).map(({ command }) => command.filter((argument) => /^(url|endCursor|oid)=/.test(argument)))).toEqual([[`url=${REPOSITORY}`, `oid=${HEAD}`, "endCursor=NEXT"]])
    expect((await commitReading(answered({ checks: [run("a", "SUCCESS")] }))).requests).toHaveLength(1)
    expect((await reading({ github: answered({ checks: [run("a", "SUCCESS")], nextPage: "NEXT" }), rest: failure(1, "gh: HTTP 502") })).reading).toEqual({ kind: "empty", reason: "failed" })
  })
})

describe("a reading that GitHub did not give", () => {
  test.each([
    ["a refused login", failure(1, "gh: Bad credentials (HTTP 401)"), "signed-out"],
    ["an unreadable repository", failure(1, "gh: Could not resolve to a Repository with the name 'acme/app'."), "failed"],
    ["a request past its time", { ...failure(0, ""), exitCode: null, timedOut: true }, "failed"],
    ["an answer of another shape", ownedCommandResult("{\"data\":{}}\n"), "failed"],
    ["an empty answer", ownedCommandResult(""), "failed"],
  ] as const)("names %s", async (_case, github, reason) => {
    expect((await reading({ github })).reading).toEqual({ kind: "empty", reason })
  })

  test("names a gh that the person's shell does not find", async () => {
    expect((await reading({ gh: false })).reading).toEqual({ kind: "empty", reason: "gh-missing" })
  })

  test("names a gh that holds no login", async () => {
    expect((await reading({ known: failure(4, "To get started with GitHub CLI, please run:  gh auth login") })).reading).toEqual({ kind: "empty", reason: "signed-out" })
  })
})

test("gh runs in the checkout, with the login shell's PATH, no prompt, and a time limit", async () => {
  const { asked } = await reading()
  expect(asked?.options).toMatchObject({ cwd: "/repo", env: { GH_PROMPT_DISABLED: "1" }, timeoutMs: 20_000 })
  expect(Object.entries(asked?.options?.env ?? {}).find(([name]) => name.toUpperCase() === "PATH")?.[1]).toBe("/login/path")
})
