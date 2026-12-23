import { Schema } from "effect"
import { defineProtocolDomain, defineProtocolModule, type HeaderReadingPart, type HeaderReadingValue, type HeaderViews } from "../protocol-module.js"
import type { RuntimeCursorIdentity } from "../runtime/runtime-ui-protocol-types.js"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The pull request whose head is the branch. A closed one is never reported. */
const PullRequestSchema = Schema.Struct({
  number: Count,
  state: Schema.Literals(["open", "draft", "merged"]),
  review: Schema.NullOr(Schema.Literals(["approved", "changes-requested"])),
  /** Absent when GitHub named no https address for the repository. */
  url: Schema.optionalKey(Schema.String),
})
export type GithubPullRequest = typeof PullRequestSchema.Type

/** The newest run of each check of the pushed commit. `count` is how many of
 *  the `total` checks are in `state`. */
const ChecksSchema = Schema.Struct({
  state: Schema.Literals(["passed", "failed", "running"]),
  count: Count,
  total: Count,
  url: Schema.optionalKey(Schema.String),
})
export type GithubChecks = typeof ChecksSchema.Type

/** Why a branch has no reading. The first two are answers. The others are
 *  failures to get one, which never replace what GitHub answered before. */
const EmptyReasonSchema = Schema.Literals(["not-pushed", "no-github-remote", "gh-missing", "signed-out", "failed"])
export type GithubEmptyReason = typeof EmptyReasonSchema.Type

const GithubReadingSchema = Schema.Union([
  /** What GitHub knows about the last pushed commit of the branch. */
  Schema.Struct({ kind: Schema.Literal("commit"), pullRequest: Schema.NullOr(PullRequestSchema), checks: Schema.NullOr(ChecksSchema) }),
  Schema.Struct({ kind: Schema.Literal("empty"), reason: EmptyReasonSchema }),
])
export type GithubReading = typeof GithubReadingSchema.Type

/** The readings of the directories that clients hold, keyed like the Git view.
 *  An entry names its branch, so a client never shows it for another one. Null
 *  while no header reading that needs GitHub is chosen, or the module is off. */
const GithubStatusViewSchema = Schema.NullOr(Schema.Struct({
  directories: Schema.Record(Schema.String, Schema.Struct({ branch: Schema.String, reading: GithubReadingSchema })),
}))
export type GithubStatusView = typeof GithubStatusViewSchema.Type

const githubStatusDomain = defineProtocolDomain({
  domain: "github_status",
  scope: "workspace",
  // One patch carries the whole view, so the newest supersedes any it overtook.
  delivery: "latest-collapsible",
  content: "whole-value",
  snapshot: {
    query: "githubStatusSnapshot",
    result: Schema.Struct({ status: GithubStatusViewSchema, snapshotPosition: Schema.Number }),
    deadline: "control",
  },
  patch: Schema.Struct({ kind: Schema.Literal("github_status.changed"), status: GithubStatusViewSchema }),
  view: { snapshot: (result) => result.status, patch: (payload) => payload.status },
})

export const githubStatusCursor = (): RuntimeCursorIdentity => ({ scope: "workspace", domain: githubStatusDomain.domain })

const EMPTY_WORDS = {
  "not-pushed": "not pushed",
  "no-github-remote": "no GitHub remote",
  "gh-missing": "gh is not installed",
  "signed-out": "signed out of gh",
  "failed": "GitHub did not answer",
} as const satisfies { readonly [Reason in GithubEmptyReason]: string }

const nothing = (words: string): HeaderReadingValue => ({ parts: [], words })

// The marks differ in shape, so that color is never the only sign.
const PASSED: HeaderReadingPart = { text: "✓", tone: "success" }
const FAILED: HeaderReadingPart = { text: "✗", tone: "error" }
const RUNNING: HeaderReadingPart = { text: "●" }

const link = (url: string | undefined) => url === undefined ? {} : { action: { kind: "link", url } as const }

/** Shows what GitHub answered about the branch in `views`, or says why there is nothing to show. */
function commitValue({ read, directory, branch }: HeaderViews, show: (commit: Extract<GithubReading, { readonly kind: "commit" }>) => HeaderReadingValue): HeaderReadingValue {
  if (branch === undefined || directory === undefined) return nothing("not on a branch")
  const status = read(githubStatusDomain)
  if (status === undefined) return nothing("checked only while shown")
  const entry = status.directories[directory]
  if (entry?.branch !== branch) return nothing("asking GitHub")
  return entry.reading.kind === "empty" ? nothing(EMPTY_WORDS[entry.reading.reason]) : show(entry.reading)
}

function pullRequestValue(views: HeaderViews): HeaderReadingValue {
  return commitValue(views, ({ pullRequest }) => {
    if (pullRequest === null) return nothing("no pull request")
    const { number, state, review, url } = pullRequest
    const mark = review === null ? [] : [review === "approved" ? PASSED : FAILED]
    // An open pull request is the ordinary case, so only its review needs a word.
    const word = state === "open" ? [] : [state]
    const reviewWords = review === null ? [] : [review === "approved" ? "approved" : "changes requested"]
    const described = [...word, ...reviewWords]
    return {
      parts: [{ text: `#${number}` }, ...mark, ...word.map((text) => ({ text }))],
      words: `#${number} ${described.length === 0 ? "open" : described.join(", ")}`,
      ...link(url),
    }
  })
}

function checksValue(views: HeaderViews): HeaderReadingValue {
  return commitValue(views, ({ checks }) => {
    if (checks === null) return nothing("no checks")
    const { state, count, total, url } = checks
    return {
      parts: [{ text: "ci" }, state === "passed" ? PASSED : state === "failed" ? FAILED : RUNNING],
      words: views.surface === "terminal" ? state : `${count} of ${total} ${total === 1 ? "check" : "checks"} ${state}`,
      ...link(url),
    }
  })
}

export const githubStatusProtocol = defineProtocolModule({
  id: "github-status",
  domains: [githubStatusDomain],
  header: [
    { id: "pull-request", label: "Pull request", select: (views) => ({ ...pullRequestValue(views), placeholder: "#…" }) },
    { id: "ci", label: "CI", select: (views) => ({ ...checksValue(views), placeholder: "ci …" }) },
  ],
})
