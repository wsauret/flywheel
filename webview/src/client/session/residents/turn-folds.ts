import { formatElapsed } from "../../../../../src/protocol/client/format.js"
import { rowIdentity, type TranscriptView, type TranscriptViewRow, type TurnFold } from "./tool-runs.js"
import { OMISSION_REASON_TEXT, selectFileChangeBody } from "../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import type { HydratedOutputBlockBody } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { isSessionWorkFile } from "../../../../../src/protocol/client/session/session-work-files.js"
import type { MutationFilesView } from "../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import { toolWorkCounts } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import type { FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import { isReturnedInputNotice } from "../../../../../src/protocol/transcript/composer-returns.js"
import { isReviewNotice } from "../../../../../src/protocol/transcript/review-notice.js"

export type TurnFileEdit = { readonly callId: string; readonly executionCwd: string | undefined; readonly evidence: NonNullable<FrontendToolEntry["mutationEvidence"]>; readonly entry: Extract<MutationFilesView["files"][number], { kind: "applied" | "display" }> }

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
        kind: "turnFold", id, rows: work.filter(row => !staysVisible(row)), open, answerId: rowIdentity(answer),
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

/** The turn's own retained mutations, grouped by path in call order. */
export function turnChangedFiles(fold: Pick<TurnFold, "rows">, bodies: { readonly [id: string]: HydratedOutputBlockBody } = {}, location = { projectRoot: "", executionCwd: "" }, metadata: ReadonlyMap<string, MutationFilesView> = new Map()) {
  const files = new Map<string, { path: string; added: number; removed: number; edits: TurnFileEdit[]; partial: boolean; omissions: string[] }>()
  // A relative path names a file in the directory that its call ran in; a
  // row from a server that predates the field resolves in the current one.
  const fileAt = (path: string, displayPath: string, executionCwd: string) => {
    const absolute = /^(?:[\\/]|[A-Za-z]:)/.test(path) ? path : `${executionCwd}/${path}`
    const segments: string[] = []
    for (const segment of absolute.split(/[\\/]+/)) {
      if (segment === "..") segments.pop()
      else if (segment !== ".") segments.push(segment)
    }
    if (!isSessionWorkFile(segments.join("/"), `${location.projectRoot.replace(/\\/g, "/").replace(/\/$/, "")}/.flywheel`)) return undefined
    const identity = /^[A-Za-z]:/.test(absolute) ? segments.join("/").toLowerCase() : segments.join("/")
    let file = files.get(identity)
    if (file === undefined) {
      file = { path: displayPath, added: 0, removed: 0, edits: [], partial: false, omissions: [] }
      files.set(identity, file)
    }
    return file
  }
  const calls = turnCalls(fold)
  for (const call of calls) {
    const body = selectFileChangeBody(call, undefined, bodies[call.id])
    if (body.kind !== "actual") continue
    const executionCwd = call.executionCwd ?? location.executionCwd
    for (const entry of metadata.get(call.id)?.files ?? []) {
      if (entry.kind === "omitted") {
        const file = fileAt(entry.path, entry.displayPath, executionCwd)
        if (file !== undefined) { file.partial = true; file.omissions.push(OMISSION_REASON_TEXT[entry.reason]) }
        continue
      }
      if (entry.kind !== "applied" && entry.kind !== "display") continue
      const evidence = entry.file
      const file = fileAt(evidence.path, evidence.displayPath, executionCwd)
      if (file === undefined) continue
      file.added += evidence.addedLines
      file.removed += evidence.removedLines
      file.partial ||= evidence.omittedLines > 0 || evidence.patch.kind !== "retained"
      if (evidence.patch.kind === "omitted") file.omissions.push(OMISSION_REASON_TEXT[evidence.patch.reason])
      else file.edits.push({ callId: call.id, executionCwd: call.executionCwd, evidence: body.mutationEvidence, entry })
    }
  }
  return [...files.values()]
}

/** The folded work's single label, built from the same tally as tool headings. */
export function turnFoldSummary(fold: Pick<TurnFold, "rows" | "duration">, metadata?: ReadonlyMap<string, MutationFilesView>) {
  const calls = turnCalls(fold)
  const { commands, tools, editedFiles, failed, complete } = toolWorkCounts(calls, metadata)
  const subagents = fold.rows.filter(row => row.kind === "agentGroup" && row.containerKind === "subagent").length
  const parts: string[] = []
  if (commands) parts.push(`ran ${commands} command${commands === 1 ? "" : "s"}`)
  if (editedFiles) parts.push(`edited ${editedFiles} file${editedFiles === 1 ? "" : "s"}${complete ? "" : " (incomplete)"}`)
  else if (!complete) parts.push("file count incomplete")
  if (tools) parts.push(`used ${tools} tool${tools === 1 ? "" : "s"}`)
  if (subagents) parts.push(`${subagents} subagent${subagents === 1 ? "" : "s"}`)
  return { label: `Worked ${formatElapsed(fold.duration)}${parts.length ? ` · ${parts.join(", ")}` : ""}`, failed }
}
