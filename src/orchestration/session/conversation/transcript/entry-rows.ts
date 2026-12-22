import { canonicalize } from "../../../../infra/providers/canonical-name.js";
import { assistantContentRuns, reasoningSummaryText } from "../../../../infra/substrate/output/assistant-content-runs.js";
import { isProgressUpdate } from "../../../../infra/providers/llm/anthropic-narration.js";
import type { AnyBlock } from "../../../../infra/substrate/events/output-blocks.js";
import { getToolDisplay } from "../../../../infra/substrate/output/tools/tool-display-registry.js";
import type { MessageEntry, ConversationEntry } from "../conversation-entry-types.js";
import { invocationBoundaryId } from "./invocation-boundary.js";
import { contentText, malformedContentPart, userMessageRow } from "./user-message-row.js";
import { redactSecrets } from "../../../../infra/redact-secrets.js";
import { interruptedLabel, RESUMED_LABEL, UNEXPECTED_EXIT_LABEL } from "../../../../infra/substrate/output/run-labels.js";
import { isContextResetRecord, isHistoricalCompletionEntry, isVisibleTurnEnd, turnEndOfEntry, CONTINUATION_MESSAGES } from "../turn-end-record.js";
import { isBriefEntry } from "../tree/brief-entry.js";
import { watchNoticeRow } from "../../../../infra/substrate/events/watch-notices.js";
import { personShellRow } from "../../../../infra/substrate/output/projector/structured-output-state.js";
import { Option } from "effect";
import { decodePersonShellContent, isPersonShellEntry } from "../tree/conversation-message-entry.js";
import type { ToolResultMessage, ToolUsePart } from "./display-sources.js";

/** System-notice line for a completed compaction. Token counts are the
 *  runtime's heuristic context estimates; paths without a measurement
 *  (failures, no-op compactions, pre-report events) fall back to the
 *  plain notice. */
export function formatCompactionReport(tokensBefore?: number, tokensAfter?: number): string {
  if (tokensBefore == null || tokensAfter == null) return "Context compacted";
  return `Context compacted: ${tokensBefore.toLocaleString("en-US")} → ${tokensAfter.toLocaleString("en-US")} tokens`;
}

type EntryItem =
  | { readonly kind: "block"; readonly block: AnyBlock }
  | { readonly kind: "tool"; readonly part: ToolUsePart; readonly index: number }
  | { readonly kind: "result"; readonly message: ToolResultMessage };

/** What one entry adds to the transcript, and the fold state after it. */
export interface EntryProjection {
  readonly items: readonly EntryItem[];
  readonly awaitingResume: boolean;
  /** A subagent's own calls run where its launch put it, whatever the copied history before its assignment moved. */
  readonly launch: boolean;
}

/** The rows one entry adds and the resume state after it. It reads no fold
 *  state except whether the turn waits on a Resume, so a fold and a render of
 *  one restored row project an entry the same way. */
export function projectEntry(entry: ConversationEntry, awaitingResume: boolean): EntryProjection {
  const items: EntryItem[] = [];
  const row = (block: AnyBlock): void => { items.push({ kind: "block", block }); };
  const result = (awaiting: boolean, launch = false): EntryProjection => ({ items, awaitingResume: awaiting, launch });
  switch (entry.kind) {
    case "message":
      break;
    case "compaction":
      row({ kind: "system", id: entry.id, message: formatCompactionReport(entry.tokensBefore, entry.tokensAfter), timestamp: entryTimestamp(entry) });
      return result(awaitingResume);
    case "branch_summary":
      row({ kind: "system", id: entry.id, message: `Branch summary: ${entry.summary}`, timestamp: entryTimestamp(entry) });
      return result(awaitingResume);
    case "session_info":
    case "leaf":
      return result(awaitingResume);
    default:
      throw malformedEntry(entry);
  }
  const timestamp = entryTimestamp(entry);
  const message = entry.message;
  const turnEnd = turnEndOfEntry(entry);
  // A planned replacement's cut and the automatic Resume after it are
  // invisible: the transcript reads as one uninterrupted turn.
  if (!isVisibleTurnEnd(turnEnd)) return result(false);
  if (turnEnd?.reason === "paused" || turnEnd?.reason === "crash") {
    // The record itself is model-facing prose; the row says what a person
    // needs, in the words the live session used when it happened.
    row({ kind: "system", id: entry.id, message: turnEnd.reason === "paused" ? interruptedLabel(turnEnd.pausedBy) : UNEXPECTED_EXIT_LABEL, timestamp });
    return result(true);
  }
  // A settled record answers only its own exchange, so it leaves a turn
  // that waits on Resume waiting. A runtime refusal stays visible as a system
  // row. Historical completion and reset records are model-facing only.
  const settledRecord = turnEnd?.reason === "settled";
  if (settledRecord && (isHistoricalCompletionEntry(entry.id) || isContextResetRecord(entry.id))) return result(awaitingResume);
  if (settledRecord && message.kind === "user" && message.origin === "system") {
    row({ kind: "system", id: entry.id, message: contentText(message.content), timestamp });
    return result(awaitingResume);
  }
  // The Resume's own continuation message says it resumed, so a Resume cut
  // again before it replied still reads as one; a reply stands in for it
  // where the continuation had no message (an older crash resume).
  const resumeContinuation = message.kind === "user" && message.origin === "system" && message.content === CONTINUATION_MESSAGES.resumed;
  let awaiting = awaitingResume;
  if (awaiting && (message.kind === "assistant" || resumeContinuation)) {
    row({ kind: "system", id: `${entry.id}:resumed`, message: RESUMED_LABEL, timestamp });
    awaiting = false;
  } else if (message.kind === "user" && message.origin !== "system" && !settledRecord) {
    awaiting = false;
  }
  switch (message.kind) {
    case "user":
      projectUserMessage(entry.id, message, timestamp, row);
      return result(awaiting, message.producer?.kind === "launch");
    case "assistant":
      if (typeof message.content === "string") {
        if (message.content.trim()) row({ kind: "text", id: entry.id, content: message.content, timestamp });
        return result(awaiting);
      }
      // Every row keeps the identity and position the live display gave it,
      // so a reopened or reseeded transcript indexes the blocks a client
      // already holds. Progress updates and signed narration are public
      // text; other thinking is a thought row, which clients show only when
      // Show thinking is on.
      for (const { part, index: partIndex, text } of assistantContentRuns(message.content)) {
        if (part.type === "text") {
          if (text?.trim()) row({ kind: "text", id: `${entry.id}:${partIndex}`, content: text, timestamp });
        } else if (part.type === "thinking" && isProgressUpdate(part)) {
          if (part.thinking.trim()) row({ kind: "text", id: `${entry.id}:${partIndex}`, content: redactSecrets(part.thinking), timestamp });
        } else if (part.type === "thinking") {
          if (part.thinking.trim()) row({ kind: "thinking", id: `${entry.id}:${partIndex}`, content: part.thinking, status: "completed", timestamp });
        } else if (part.type === "reasoning") {
          const summary = reasoningSummaryText(part);
          if (summary.trim()) row({ kind: "thinking", id: `${entry.id}:${partIndex}`, content: summary, status: "completed", timestamp });
        } else if (part.type === "image") {
          row({ kind: "system", id: `${entry.id}:${partIndex}`, message: `[image: ${part.mediaType}]`, timestamp });
        } else if (part.type === "tool_use") {
          const lead = getToolDisplay(canonicalize(part.name)).leadingText?.(part.input);
          if (lead) row({ kind: "text", id: `${entry.id}:${partIndex}:lead`, content: lead, timestamp });
          items.push({ kind: "tool", part, index: partIndex });
        } else {
          throw malformedContentPart(part);
        }
      }
      return result(awaiting);
    case "toolResult":
      items.push({ kind: "result", message });
      return result(awaiting);
    case "system":
      if ("contentRepair" in message) return result(awaiting);
      if (isPersonShellEntry(entry)) {
        const launch = decodePersonShellContent(message.content);
        if (Option.isSome(launch)) {
          const { command, shell, projectRoot } = launch.value;
          row(personShellRow(entry.id, command, { timestamp }, shell, projectRoot));
        } else {
          row({ kind: "system", id: entry.id, timestamp, level: "error", message: "Cannot read the saved shell command." });
        }
        return result(awaiting);
      }
      row({
        kind: "system",
        id: entry.id,
        message: message.content,
        timestamp,
        // The notice's own evidence, on the notice block: no tool row is
        // synthesized for a write no tool call in this branch made.
        ...("mutationEvidence" in message ? { mutationEvidence: message.mutationEvidence } : {}),
      });
      return result(awaiting);
    case "compactionSummary":
      row({ kind: "system", id: entry.id, message: message.content, timestamp });
      return result(awaiting);
    default:
      throw malformedMessage(message);
  }
}

function projectUserMessage(id: string, message: Extract<MessageEntry["message"], { kind: "user" }>, timestamp: number, row: (block: AnyBlock) => void): void {
  // Inline step/skill invocations render as their divider plus the raw
  // user arguments; the expanded prompt body is model-facing only.
  if (message.invocation) {
    row({ kind: "divider", id: invocationBoundaryId(id), label: message.invocation.label, timestamp });
    if (message.invocation.args) {
      row({ kind: "userMessage", id, content: message.invocation.args, timestamp, pending: false, injected: false, ...(message.submissionIds?.length ? { submissionIds: message.submissionIds } : {}) });
    }
    return;
  }
  // A watch notice is a row named by the command's summary or text under
  // the notice's key, as the live display paints it (PI-AGENT-159). A held notice commits
  // under its one key as the entry id, so the id is the key.
  const watch = message.origin === "system" ? watchNoticeRow([id], contentText(message.content)) : undefined;
  if (watch) {
    row({ kind: "system", id, message: watch.text, timestamp, watch: watch.watch });
  } else if (message.origin !== "system" || isBriefEntry(id)) {
    // System-origin user-role messages are model-visible but hidden from the
    // user, matching the live renderer, which never paints them. An
    // agent's brief is the one that stays a row: the agent view opens with
    // it, and the workflow transcript filters it out with the other
    // seeded prompts.
    row(userMessageRow(id, message, timestamp));
  }
}

export function entryTimestamp(entry: ConversationEntry): number {
  return Date.parse(entry.timestamp);
}

function malformedEntry(entry: { readonly kind: never }): Error {
  return new Error(`Malformed session tree entry kind: ${String(entry.kind)}`);
}

function malformedMessage(message: { readonly kind: never }): Error {
  return new Error(`Malformed session tree message kind: ${String(message.kind)}`);
}
