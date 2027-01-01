import { Option, Schema } from "effect"
import { processLoginShellPath } from "../../../infra/environment/login-shell-path.js"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { shellPathKey, type ShellEnvironment } from "../../agent-runtime/tools/bash/shell-environment.js"
import type { PullSource } from "./source.js"

type Query = <A>(query: string, fields: string[], response: Schema.Codec<A>) => Promise<A>

// gh --paginate can follow only one connection. Read the first pages together,
// then follow each overflow through its own node, including replies on old threads.
function connection<A>(parent: string, field: string, fields: string, item: Schema.Codec<A>) {
  const page = Schema.Struct({
    pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
    nodes: Schema.Array(item),
  })
  const selection = `pageInfo{hasNextPage endCursor} nodes{${fields}}`
  const response = Schema.Struct({ data: Schema.Struct({ node: Schema.Struct({ page }) }) })
  return {
    page,
    first: `${field}(first:100){${selection}}`,
    async all(query: Query, id: string, initial: typeof page.Type) {
      let current = initial
      const nodes = [...current.nodes]
      while (current.pageInfo.hasNextPage) {
        const after = current.pageInfo.endCursor
        if (!after) throw new Error("GitHub did not return the next page cursor.")
        const number = field === "contexts" ? ",$number:Int!" : ""
        const next = await query(`query($id:ID!,$after:String!${number}){
          node(id:$id){...on ${parent}{page:${field}(first:100,after:$after){${selection}}}}
        }`, ["-f", `id=${id}`, "-f", `after=${after}`], response)
        current = next.data.node.page
        nodes.push(...current.nodes)
      }
      return nodes
    },
  }
}

const id = Schema.String
const feedback = Schema.Struct({ id, updatedAt: Schema.String })
const comments = connection("PullRequest", "comments", "id updatedAt", feedback)
const reviews = connection("PullRequest", "reviews", "id updatedAt state", Schema.Struct({ ...feedback.fields, state: Schema.String }))
const replies = connection("PullRequestReviewThread", "comments", "id updatedAt", feedback)
const threads = connection("PullRequest", "reviewThreads", `id isResolved isOutdated ${replies.first}`, Schema.Struct({
  id, isResolved: Schema.Boolean, isOutdated: Schema.Boolean, comments: replies.page,
}))
const check = Schema.Union([
  Schema.Struct({
    __typename: Schema.Literal("CheckRun"), id, isRequired: Schema.Boolean, name: Schema.String,
    status: Schema.String, conclusion: Schema.NullOr(Schema.String), startedAt: Schema.NullOr(Schema.String),
    checkSuite: Schema.NullOr(Schema.Struct({
      app: Schema.NullOr(Schema.Struct({ id })),
      workflowRun: Schema.NullOr(Schema.Struct({ event: Schema.String, workflow: Schema.Struct({ id }) })),
    })),
  }),
  Schema.Struct({
    __typename: Schema.Literal("StatusContext"), id, isRequired: Schema.Boolean, context: Schema.String,
    state: Schema.String, createdAt: Schema.String,
  }),
])
const contexts = connection("StatusCheckRollup", "contexts", `__typename
  ...on CheckRun{id isRequired(pullRequestNumber:$number) name status conclusion startedAt checkSuite{app{id} workflowRun{event workflow{id}}}}
  ...on StatusContext{id isRequired(pullRequestNumber:$number) context state createdAt}`, check)
const pullQuery = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    id headRefOid state mergeable mergeStateStatus isDraft reviewDecision
    baseRef{refUpdateRule{requiredStatusCheckContexts}}
    ${comments.first} ${reviews.first} ${threads.first}
    commits(last:1){nodes{commit{oid statusCheckRollup{id ${contexts.first}}}}}
  }}
}`
const pullRequest = Schema.Struct({
  id, headRefOid: Schema.String, state: Schema.Literals(["OPEN", "MERGED", "CLOSED"]),
  isDraft: Schema.Boolean, mergeable: Schema.String, mergeStateStatus: Schema.String, reviewDecision: Schema.NullOr(Schema.String),
  baseRef: Schema.NullOr(Schema.Struct({
    refUpdateRule: Schema.NullOr(Schema.Struct({ requiredStatusCheckContexts: Schema.NullOr(Schema.Array(Schema.String)) })),
  })),
  comments: comments.page, reviews: reviews.page, reviewThreads: threads.page,
  commits: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ commit: Schema.Struct({
    oid: Schema.String, statusCheckRollup: Schema.NullOr(Schema.Struct({ id, contexts: contexts.page })),
  }) })) }),
})
const response = Schema.Struct({ data: Schema.Struct({ repository: Schema.Struct({ pullRequest }) }) })

/** Use the same GitHub CLI environment for subscriptions and current-state reads. */
export function githubEnvironment() {
  const env: ShellEnvironment = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" }
  const key = shellPathKey(env, process.platform)
  env[key] = processLoginShellPath.current() ?? env[key]
  return env
}

/** Read metadata only. Refuse partial, malformed or mixed-head readings without exposing gh output. */
export async function readPull(source: PullSource, signal: AbortSignal, run: OwnedCommandRunner) {
  const env = githubEnvironment()
  const query: Query = async (document, fields, schema) => {
    const result = await run(["gh", "api", "graphql", "-f", `query=${document}`, "-F", `number=${source.number}`, ...fields],
      { signal, env, timeoutMs: 20_000 })
    signal.throwIfAborted()
    if (result.timedOut || result.exitCode !== 0 || result.stdoutTruncated) throw new Error("Could not read the pull request with gh.")
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(result.stdout)
    if (Option.isNone(decoded)) throw new Error("GitHub did not return a complete pull request.")
    return decoded.value
  }
  const [owner, name] = source.repo.split("/")
  const { data } = await query(pullQuery, ["-f", `owner=${owner}`, "-f", `name=${name}`], response)
  const pr = data.repository.pullRequest
  if (pr.state !== "OPEN") return { state: pr.state } as const
  const commit = pr.commits.nodes[0]?.commit
  if (commit?.oid !== pr.headRefOid) throw new Error("GitHub did not return the current head commit.")
  const rollup = commit.statusCheckRollup
  const checks = rollup ? await contexts.all(query, rollup.id, rollup.contexts) : []
  const discussion = await comments.all(query, pr.id, pr.comments)
  const decisions = await reviews.all(query, pr.id, pr.reviews)
  const inline = []
  for (const thread of await threads.all(query, pr.id, pr.reviewThreads)) {
    inline.push({ ...thread, comments: await replies.all(query, thread.id, thread.comments) })
  }
  return { state: pr.state, pr, checks, discussion, decisions, inline } as const
}
