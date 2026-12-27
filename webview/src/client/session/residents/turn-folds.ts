import { formatClockParts } from "../../format/format-time.js"
import { formatElapsed } from "../../../../../src/protocol/client/format.js"
import { rowIdentity, type TranscriptView, type TranscriptViewRow, type TurnFold } from "./tool-runs.js"
import { toolGroupSummaryParts } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { isReturnedInputNotice } from "../../../../../src/protocol/transcript/composer-returns.js"
import { isReviewNotice } from "../../../../../src/protocol/transcript/review-notice.js"

const personMessage = (row: TranscriptViewRow) => row.kind === "userMessage" && !row.pending && !row.injected && row.from === undefined
const personalCommand = (row: TranscriptViewRow) => row.kind === "tool" && row.personShell !== undefined
const isWork = (row: TranscriptViewRow) => row.kind === "toolGroup" || (row.kind === "tool" && !personalCommand(row)) || row.kind === "agentGroup" || row.kind === "thinking" || row.kind === "text" || row.kind === "question"
const reviewOnly = (row: TranscriptViewRow) => row.kind === "toolGroup" && row.members.length > 0 && row.members.every(isReviewNotice)
/** A workflow card stays in view after its turn folds, in its finished
 *  form: it says what the workflow did, which the fold line cannot. */
const isWorkflowCard = (row: TranscriptViewRow) => row.kind === "agentGroup" && row.containerKind === "workflow"
const staysVisible = (row: TranscriptViewRow) => personalCommand(row) || isWorkflowCard(row) || (row.kind === "system" && isReturnedInputNotice(row.id))
const hasError = (row: TranscriptViewRow): boolean => {
  if (row.kind === "system") return row.level === "error"
  if (row.kind === "agentGroup") return row.status === "error"
  return false
}

/** A settled turn stays open unless the reader closes it. A closed turn
 *  keeps its workflow cards, returned input and answer in place. */
export function foldWebTurns<Row extends TranscriptViewRow>(view: TranscriptView<Row>, atRest: boolean, choice: (id: string) => boolean | undefined = () => undefined, settledIds: ReadonlySet<string> = new Set()): TranscriptView<Row | TurnFold> {
  const rows: (Row | TurnFold)[] = []
  let start = 0
  while (start < view.rows.length) {
    const person = view.rows[start]
    const workStart = person !== undefined && personMessage(person) ? start + 1 : start
    let end = workStart
    while (end < view.rows.length && !personMessage(view.rows[end]!)) end += 1
    const span = view.rows.slice(workStart, end)
    const answerOffset = span.findLastIndex(row => row.kind === "text")
    const answer = span[answerOffset]
    const id = answer === undefined ? undefined : turnFoldId(answer)
    const foldable = person !== undefined && personMessage(person) && id !== undefined && (atRest || settledIds.has(id)) && answer !== undefined
      && span.slice(0, answerOffset).some(row => isWork(row) && !isWorkflowCard(row))
      && !span.slice(answerOffset + 1).some(row => isWork(row) && !reviewOnly(row)) && !span.some(hasError)
      && !(view.pendingQuestion && end === view.rows.length)
    if (!foldable || answer === undefined || id === undefined || person === undefined) rows.push(...view.rows.slice(start, end))
    else {
      const work = span.slice(0, answerOffset)
      const open = choice(id) ?? true
      rows.push(person, {
        kind: "turnFold", id, rows: work.filter(row => !staysVisible(row)), open,
        timestamp: person.timestamp,
        duration: answer.timestamp - person.timestamp,
      }, ...(open ? work : work.filter(staysVisible)), ...span.slice(answerOffset))
    }
    start = end
  }
  return { rows, pendingQuestion: view.pendingQuestion }
}

const turnFoldId = (answer: TranscriptViewRow) => `turnFold:${rowIdentity(answer)}`

/** Folds successive windows of one transcript. Person messages can arrive
 *  mid-turn and the wire carries no turn id, so only folds observed at rest
 *  survive a later running frame. The resident session owns this memory
 *  through recovery and a return from another session. */
export function createTurnFolds() {
  let settled: ReadonlySet<string> = new Set()
  return <Row extends TranscriptViewRow>(view: TranscriptView<Row>, atRest: boolean, choice: (id: string) => boolean | undefined): TranscriptView<Row | TurnFold> => {
    const folded = foldWebTurns(view, atRest, choice, settled)
    const folds = new Set<string>()
    for (const row of folded.rows) if (row.kind === "turnFold") folds.add(row.id)
    settled = folds
    return folded
  }
}

/** The parent calls in transcript order, without delegated children. */
export function turnCalls(fold: Pick<TurnFold, "rows">) {
  return fold.rows.flatMap(row => row.kind === "toolGroup" ? row.children : row.kind === "tool" ? [row] : [])
}

/** The folded work's single label, built from the same tally as tool headings. */
export function turnFoldSummary(fold: TurnFold) {
  const { date } = formatClockParts(fold.timestamp)
  const duration = `Worked ${formatElapsed(fold.duration)}${date ? ` on ${date}` : ""}`
  if (fold.open) return duration
  const { heading, failed } = toolGroupSummaryParts(turnCalls(fold))
  const subagents = fold.rows.filter(row => row.kind === "agentGroup" && row.containerKind === "subagent").length
  const parts: string[] = []
  if (heading) parts.push(heading.charAt(0).toLowerCase() + heading.slice(1))
  if (subagents) parts.push(`${subagents} subagent${subagents === 1 ? "" : "s"}`)
  if (failed) parts.push(`${failed} failed`)
  return [duration, ...parts].join(", ")
}
