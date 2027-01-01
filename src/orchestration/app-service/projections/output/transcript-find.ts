import { createBoundedWorkerSpawner } from "../../../../infra/process/workers/bounded-worker-spawner.js"
import { embeddedEntrySpecifier, runsThroughBun } from "../../../../infra/platform/cli-subprocess.js"
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { isAgentInFlight, type AnyBlock } from "../../../../infra/substrate/events/output-blocks.js"
import { terminateWorker } from "../../../../infra/process/workers/worker-termination.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { compileFind, type FindRange, TRANSCRIPT_FIND_LIMIT, visibleThinking } from "../../../../protocol/transcript/transcript-find.js"
import { subagentLine } from "../../../../protocol/client/work/subagent-line.js"
import { isScriptCarrier } from "../../../../protocol/transcript/script-anchor.js"
import { watchRowView } from "../../../../protocol/transcript/notice-rows.js"
import type { TranscriptFindMatch, TranscriptFindRequest, TranscriptFindResult } from "../../../../protocol/transcript/transcript-protocol-types.js"
import type { IndexedBlockReader } from "../../../session/conversation/transcript/branch-history-builder.js"

/** Blocks read together: the cold rows of one chunk share one batched read. */
const READ_CHUNK = 64
/** A pattern that matches for longer than this ends its scan. It stays below
 *  the client's deadline for transcript reads, so the client reads why. */
const FIND_BUDGET_MS = 10_000
/** Finds that count at once in this process. Each one can hold its own
 *  thread for the whole budget, so a find past this bound fails at once: a
 *  queue would hold it behind slow patterns past the client's deadline. */
const MAX_LIVE_FINDS = 4
let liveFinds = 0

/** The texts of one scan and the pattern to count in each, as the find
 *  thread receives them. */
export interface FindJob {
  readonly pattern: string
  readonly regex: boolean
  readonly matchCase: boolean
  readonly includeContext?: boolean
  readonly texts: readonly string[]
}

/** Counts, or the actual ranges when requested. The list stops at the text
 *  whose matches take the total past `TRANSCRIPT_FIND_LIMIT`. */
type FindCounts = readonly (number | readonly FindRange[])[]

export type FindAnswer = { readonly kind: "done"; readonly counts: FindCounts } | { readonly kind: "failed"; readonly message: string }

/** Finds a text or a pattern in a session's whole transcript from
 *  `fromBlockIndex` on, block by block in document order, from the complete
 *  blocks the executor holds: a client window holds a bounded page of them and
 *  wire-truncated bodies. A person's pattern can backtrack without end, so the
 *  matching runs on its own thread, never on the executor's event loop, and
 *  ends after a time budget. The result names the first block that can still
 *  change, so a client that follows live output asks again only from there. */
export async function findInTranscript(sequence: IndexedBlockReader, request: TranscriptFindRequest, countMatches: (job: FindJob) => Promise<FindCounts> = countOnWorker): Promise<TranscriptFindResult> {
  if (compileFind(request).kind !== "ready") throw new Error("The find pattern is not a valid regular expression")
  if (liveFinds >= MAX_LIVE_FINDS) throw new Error("Too many finds are running. Try again in a moment.")
  liveFinds += 1
  try {
    return await findFrom(sequence, request, countMatches)
  } finally {
    liveFinds -= 1
  }
}

async function findFrom(sequence: IndexedBlockReader, request: TranscriptFindRequest, countMatches: (job: FindJob) => Promise<FindCounts>): Promise<TranscriptFindResult> {
  const blockCount = sequence.blockCount
  const endIndex = Math.min(request.beforeBlockIndex ?? blockCount, blockCount)
  const from = Math.min(request.fromBlockIndex, endIndex)
  if (from === endIndex) return { matches: [], more: false, openFromBlockIndex: from, blockCount }
  // A tool row stays memoized in the resident transcript projection, as it
  // does when a client scrolls to it, until the resident cache evicts the
  // session. Each new pattern scans the whole transcript again, and the memo
  // spares that scan a read of every row from the store.
  const blocks: AnyBlock[] = []
  for (let start = from; start < endIndex; start += READ_CHUNK) {
    const indices = Array.from({ length: Math.min(READ_CHUNK, endIndex - start) }, (_, offset) => start + offset)
    blocks.push(...await Promise.all(indices.map((index) => sequence.readBlock(index))))
  }
  const texts = blocks.map((block) => searchableText(block, request.includeThinking))
  const counts = await countMatches({ pattern: request.pattern, regex: request.regex, matchCase: request.matchCase, includeContext: request.includeContext, texts })
  const matches: TranscriptFindMatch[] = []
  for (const [offset, found] of counts.entries()) {
    const block = blocks[offset]
    const text = texts[offset]
    if (block === undefined || text === undefined) break
    const blockId = blockIdentity(block)
    const count = typeof found === "number" ? found : found.length
    for (let occurrence = 0; occurrence < count; occurrence += 1) {
      const hit = { blockId, blockIndex: from + offset, occurrence }
      const range = typeof found === "number" ? undefined : found[occurrence]
      if (!range) { matches.push(hit); continue }
      // A regex can select the whole body. Never send it once per hit.
      const { start, end } = range
      matches.push({ ...hit, context: {
        offset: start,
        before: text.slice(Math.max(0, start - 32), start),
        match: end - start > 96 ? `${text.slice(start, start + 96)}…` : text.slice(start, end),
        after: text.slice(end, end + 32),
      } })
    }
  }
  const overflow = matches[TRANSCRIPT_FIND_LIMIT]
  const unsettled = blocks.slice(0, counts.length).findIndex((block) => !isSettled(block))
  const openFromBlockIndex = unsettled >= 0 ? from + unsettled : Math.min(from + counts.length, blockCount - 1)
  if (!overflow) return { matches, more: false, openFromBlockIndex, blockCount }
  return { matches: matches.slice(0, TRANSCRIPT_FIND_LIMIT), more: true, overflowBlockIndex: overflow.blockIndex, openFromBlockIndex, blockCount }
}

/** Counts the matches of each text of `job`: the work of the find thread. */
export function countFindMatches(job: FindJob): FindCounts {
  const compiled = compileFind(job)
  if (compiled.kind !== "ready") throw new Error("The find pattern is not a valid regular expression")
  const counts: (number | readonly FindRange[])[] = []
  let total = 0
  for (const text of job.texts) {
    const ranges = text === "" ? [] : compiled.matcher(text, TRANSCRIPT_FIND_LIMIT + 1 - total)
    counts.push(job.includeContext && ranges.length ? ranges : ranges.length)
    total += ranges.length
    if (total > TRANSCRIPT_FIND_LIMIT) break
  }
  return counts
}

/** Runs one job on its own Worker and ends the Worker once the job answers,
 *  fails, or runs past the budget. */
async function countOnWorker(job: FindJob): Promise<FindCounts> {
  // The generation budget applies per scan: each scan owns one Worker.
  const spawn = createBoundedWorkerSpawner("transcript-find")
  const specifier = runsThroughBun(process.execPath)
    ? new URL("transcript-find-worker.ts", import.meta.url).href
    : embeddedEntrySpecifier(import.meta.dir, "transcript-find-worker.js")
  const worker = spawn(specifier, { name: "flywheel-transcript-find", smol: true })
  DebugLog.record({ type: "runtime.worker.allocated", payload: { kind: "transcript-find" } })
  const answered = Promise.withResolvers<FindAnswer>()
  const budget = setTimeout(() => answered.resolve({ kind: "failed", message: "The find pattern took too long to match. Try a simpler pattern." }), FIND_BUDGET_MS)
  worker.addEventListener("message", (event: MessageEvent<FindAnswer>) => answered.resolve(event.data))
  worker.addEventListener("error", (event) => answered.resolve({ kind: "failed", message: `The find Worker failed: ${event.message || "it reported no cause"}` }))
  worker.addEventListener("close", () => answered.resolve({ kind: "failed", message: "The find Worker ended before it answered" }), { once: true })
  try {
    worker.postMessage(job, [])
    const answer = await answered.promise
    if (answer.kind === "failed") throw new Error(answer.message)
    return answer.counts
  } finally {
    clearTimeout(budget)
    await terminateWorker(worker)
  }
}

/** Whether a block can no longer change. A text block has no state of its
 *  own, so only the last block of a transcript counts as one that can grow. */
function isSettled(block: AnyBlock): boolean {
  switch (block.kind) {
    // A script in the background still gains rows after its own, which moves every later row.
    case "tool": return block.status !== "pending" && block.status !== "streaming" && block.status !== "blocked" && !(isScriptCarrier(block) && block.background === true && block.endedAt === undefined)
    case "thinking": return block.status === "completed"
    case "agentGroup": return !isAgentInFlight(block.status)
    case "userMessage": return !block.pending
    case "question": return block.answers !== undefined || block.cancelled === true
    default: return true
  }
}

/** The words a reader sees in one block, one field per line so that no match
 *  spans two fields. A queued message is not sent yet, and the operations of
 *  an agent card belong to the agent's own transcript. A watch row is found
 *  by its label, as every client shows it, and by all of its lines. A script
 *  contributes only its calls. */
function searchableText(block: AnyBlock, includeThinking: boolean): string {
  switch (block.kind) {
    case "text": return block.content
    case "thinking": return includeThinking ? visibleThinking(block) : ""
    case "userMessage": return block.pending ? "" : joinFields([block.content, block.from?.personWords])
    case "tool": return isScriptCarrier(block) ? "" : joinFields([block.presentation.name, block.presentation.summary, block.presentation.detail, block.invocationBody?.content, block.imageText, block.content])
    case "agentGroup": return block.containerKind === "subagent" ? subagentLine(block, undefined).goal : joinFields([block.label, block.description])
    case "question": return joinFields(block.questions.flatMap((entry) => [entry.header, entry.question, ...entry.choices.map((choice) => choice.label)]).concat(Object.values(block.answers ?? {})))
    case "system": {
      if (block.watch === undefined) return block.message
      const view = watchRowView({ watch: block.watch, message: block.message }, true)
      return joinFields([view.label, view.counts, view.ending, ...view.lines])
    }
    case "divider": return block.label
    case "degraded": return block.notice
  }
}

function joinFields(fields: readonly (string | undefined)[]): string {
  return fields.filter((field): field is string => field !== undefined && field !== "").join("\n")
}
