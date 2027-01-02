import { dirname } from "node:path"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs } from "../../../infra/diagnostics/operation-log.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { parseStoredSessionRuntimeFact } from "../../../infra/substrate/runtime-facts/runtime-fact-parser.js"
import { capturedFacts, type AsyncEventStateReadSurface, type AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { repositoryCommands } from "../../agent-runtime/tools/bash/bash-write-credit.js"
import { interceptBashCommand, type ResolvedShellCommands } from "../../agent-runtime/tools/bash/policy/bash-command-policy.js"
import { sessionParentage } from "../../session/metadata/catalog/session-parentage.js"
import { owningChat } from "../../session/metadata/session-metadata-projection.js"
import { othersCommits } from "./claims.js"
import { recordSources } from "./facts.js"
import { operations } from "./ownership.js"
import { creditPush } from "./segments.js"
import { heldReview } from "./state.js"
import { branchAt, historyGit, projectRepositories, pushedTo, pushesSince, type Push, type PushTarget, type RepositoryAccess } from "./transitions.js"

const log = Log.create({ service: "review" })

interface PushCommand {
  readonly sessionId: string
  readonly start: number
  readonly position: number
  readonly targets: readonly PushTarget[]
  end?: number
  failed?: boolean
  /** The start of what the command printed. */
  output: string
}

/** What a recorded shell command can have pushed. */
async function targetsOf(command: string): Promise<PushTarget[]> {
  let resolved: ResolvedShellCommands | undefined
  await interceptBashCommand(command, { onResolved: parsed => { resolved = parsed } })
  return operations("/", repositoryCommands(command, resolved)).flatMap(item => item.kind === "push" ? [item.target] : [])
}

/** The push commands that the sessions recorded, by the id of their call. Most commands push nothing, so the stored text
 *  decides which of them are read. */
async function pushCommands(reader: AsyncEventStateReadSurface, sessions: ReadonlySet<string>, signal: AbortSignal): Promise<Map<string, PushCommand>> {
  const commands = new Map<string, PushCommand>()
  for await (const event of capturedFacts(reader, { aggregateIds: [...sessions].map(id => `session:${id}`), types: ["tool.input.completed"] })) {
    signal.throwIfAborted()
    if (!/\bpush\b/.test(JSON.stringify(event.payload))) continue
    const fact = parseProjectionFact(event, parseStoredSessionRuntimeFact)
    if (fact.type !== "tool.input.completed") continue
    const { toolUseId, toolName, input: { command } } = fact.payload
    if (toolName !== "bash" || typeof command !== "string" || !/\bgit\b/.test(command)) continue
    const targets = await targetsOf(command)
    if (targets.length) commands.set(toolUseId, { sessionId: event.sessionId, start: event.timestamp, position: event.position, targets, output: "" })
    // The parse of a shell command is long enough to be a step of its own.
    await yieldToNextTask()
  }
  return commands
}

/** Adds to the push commands of one session how each ended. */
async function readEnds(reader: AsyncEventStateReadSurface, sessionId: string, commands: ReadonlyMap<string, PushCommand>, signal: AbortSignal): Promise<void> {
  const afterPosition = Math.min(...[...commands.values()].map(({ position }) => position))
  const facts = capturedFacts(reader, {
    aggregateId: `session:${sessionId}`, types: ["tool.result.recorded", "tool.background_command.recorded"], toolUseIds: [...commands.keys()],
  }, { afterPosition })
  for await (const event of facts) {
    signal.throwIfAborted()
    const fact = parseProjectionFact(event, parseStoredSessionRuntimeFact)
    if (fact.type !== "tool.result.recorded" && fact.type !== "tool.background_command.recorded") continue
    const command = commands.get(fact.payload.toolUseId)
    if (!command) continue
    if (fact.type === "tool.result.recorded") {
      command.output = fact.payload.contentPreview ?? (typeof fact.payload.content === "string" ? fact.payload.content : "")
      command.failed ||= fact.payload.outcome !== "ok"
    }
    // A background command returns before its push. Only its record says when it ended.
    command.end = Math.max(command.end ?? 0, fact.type === "tool.background_command.recorded" && fact.payload.state === "settled" ? fact.payload.settledAtMs : event.timestamp)
  }
}

/** A line of Git about one branch of a push or a fetch. Only an update names a commit, and its new side is the pushed one. */
const UPDATE = /^\s*[+*]? *(?:[0-9a-f]+\.\.\.?([0-9a-f]{7,64})|\[new branch\]) +\S+ +-> (\S+)/
/** What Git says when it pushed nothing, or not all. Other Git commands of the call can fail with other words. */
const NOT_PUSHED = /^(Everything up-to-date|error: (failed to push|src refspec)|\s*[!=] \[|fatal: (unable to access|Could not read from remote|The current branch|No configured push|You are not currently on|.* does not appear to be a git repository))/m

/** What the output says of a push, or undefined when it says nothing. */
function updatesIn(output: string): { readonly head: string | undefined; readonly branch: string }[] | undefined {
  let isFetch = false
  const updates = output.split("\n").flatMap(line => {
    if (/^(From|To) /.test(line)) isFetch = line.startsWith("From ")
    // The heading of a fetch can be cut off. Its branches are then those of the usual remote, which no push names so.
    const [, head, branch] = UPDATE.exec(line) ?? []
    return isFetch || branch === undefined || branch.startsWith("origin/") ? [] : [{ head, branch }]
  })
  return updates.length || NOT_PUSHED.test(output) ? updates : undefined
}

/** Whether the output names the branch. The stored preview ends in three dots where it was cut, which no branch name holds. */
const isNamed = (branch: string, printed: string) => printed.endsWith("...") ? branch.startsWith(printed.slice(0, -3)) : branch === printed

/** The pushes of one command: those that its output names, or for a silent one the only one of its time that it can have
 *  made. No other chat's commands are read, so several pushes of that time without a name could be anybody's. */
function pushesOf<P extends Push>({ start, end = start, failed, output, targets }: PushCommand, all: readonly P[]): readonly P[] {
  const during = all.filter(({ at, ref }) => at >= Math.floor(start / 1000) && at <= Math.floor(end / 1000) &&
    targets.some(target => pushedTo(target, ref)?.length !== 0))
  const updates = updatesIn(output)
  if (!updates) return during.length === 1 && !failed ? during : []
  return updates.flatMap(({ head, branch }) => {
    const named = during.filter(push => isNamed(branchAt(push.ref), branch) && (head === undefined ? push.old === undefined : push.head.startsWith(head)))
    // A new branch is named without its commit.
    return head === undefined && named.length > 1 ? [] : named
  })
}

interface FillServices {
  readonly projectionReader: AsyncEventStateReadSurface
  readonly eventWriter: AsyncEventWriter
  readonly access: RepositoryAccess
  /** Whether Review observed every command of a chat. */
  readonly isObserved: (chat: { readonly createdAt?: string }) => boolean
  /** Runs one step while no observed command is recorded. */
  readonly exclusive: <T>(task: () => Promise<T>) => Promise<T>
}

/** Credits the pushes that the chat's agents made before Review observed their commands, and records that it is done. The
 *  recorded commands say when, and Git's log of the remote branches says what. What it observed is judged already, also when
 *  that was nothing, so a chat that started under observation needs no search. It reads only the sessions of this chat. */
export async function fillPushes({ projectionReader, eventWriter, access, isObserved, exclusive }: FillServices, sessionId: string, signal: AbortSignal): Promise<void> {
  const startedAt = performance.now()
  const chat = await owningChat(projectionReader, sessionId)
  if (chat && isObserved(chat)) return recordSources(eventWriter, [], { sessionId })
  const sessions = await sessionParentage(projectionReader).descendants([sessionId])
  const commands = await pushCommands(projectionReader, sessions, signal)
  for (const [actor, own] of Map.groupBy(commands, ([, command]) => command.sessionId)) await readEnds(projectionReader, actor, new Map(own), signal)
  // Read last and in turn with the records, so that it covers each observed command among these.
  const { observedSince } = await exclusive(() => heldReview(projectionReader, sessionId).replay())
  for (const [id, { end }] of commands) if (end === undefined || end >= observedSince) commands.delete(id)
  const first = Math.min(...[...commands.values()].map(({ start }) => start))
  const all: (Push & { readonly commonDir: string })[] = []
  for (const commonDir of commands.size ? await projectRepositories(access) : []) {
    for (const push of await pushesSince(historyGit(access, commonDir), commonDir, Math.floor(first / 1000) * 1000, null)) all.push({ ...push, commonDir })
  }
  const actors = new Map([...commands.values()].flatMap(command => pushesOf(command, all).map(push => [push, command.sessionId] as const)))
  /** Whether the push brought something that the chat did not have. */
  const credit = ({ commonDir, ...push }: (typeof all)[number], actor: string) => exclusive(async () => {
    const { sources } = await heldReview(projectionReader, sessionId).replay()
    const changed = await creditPush(historyGit(access, commonDir), { owner: sessionId, actor, sources }, { commonDir, checkout: dirname(commonDir) }, push,
      { isOthers: await othersCommits(projectionReader, sessionId) })
    await recordSources(eventWriter, changed)
    return changed.length > 0
  })
  let credited = 0
  for (const push of all) {
    const actor = actors.get(push)
    if (actor === undefined) continue
    signal.throwIfAborted()
    if (await credit(push, actor)) credited++
  }
  await recordSources(eventWriter, [], { sessionId })
  log.info("review history filled", { sessionId, sessions: sessions.size, commands: commands.size, credited, durationMs: durationMs(startedAt) })
}