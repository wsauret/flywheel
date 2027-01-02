import { Option, Result, Schema } from "effect";
import { redactSecrets } from "../../../redact-secrets.js";
import { AgentFailureDisplaySchema, TOOL_PREVIEW_LINE_LIMIT, type AgentFailureDisplay, type ToolEntry } from "../../events/output-blocks.js";
import { resultImages, type LlmToolOutputPart } from "../../../providers/llm/tool-output-part-schema.js";
import { contractReadRow, getToolDisplay, resolveToolRowPresentation } from "../tools/tool-display-registry.js";
import { imageRowFields } from "../tools/row-images.js";
import { ordinaryToolRow } from "../tools/invocation-body.js";
import type { ToolDisplay } from "../tools/types.js";
import { sanitizeExternalText } from "../control-characters.js";
import { blockedNotice, blockedStatusLine, extractErrorText, launderToolError, resolveAgentFailureDisplay } from "../output-formatter.js";
import { MutationEvidenceSchema } from "../../file-mutations/mutation-evidence-schema.js";
import type { MutationEvidence } from "../../file-mutations/mutation-evidence.js";
import { numberField } from "../tools/json-field.js";
import type { PlacedTool } from "./output-tool-projection-types.js";
import type { StructuredOutputBuilder } from "./structured-output-builder.js";
import type { ToolOutcome } from "../../runtime-facts/tool-outcome.js";
import { asRecord } from "../../../guards/record.js";
import { ToolResultActionSchema, type ToolResultAction } from "../../events/tool-result-action.js";
import { mutationEvidenceSummaryDisplayPaths } from "../display-paths.js";
import { singleLine } from "../tools/detail-helpers.js";
import { summaryLine } from "../text/summary-line.js";

/** What a tool's recorded result contributes to its ordinary row, plus the
 * canonical artifact of a durable mutation. */
export interface ToolResultDisplayFields {
  exitCode?: number;
  noMatch?: true;
  /** How long the call's own work ran, when its tool measured it. Absent for a launch whose work goes on after it. */
  ranMs?: number;
  background?: boolean;
  mutationEvidence?: MutationEvidence;
  resultAction?: ToolResultAction;
  agentFailure?: AgentFailureDisplay;
}

/** A command's settled record: its tail, and the project edits a mutating
 *  command published at exit when it settled after its result was recorded. */
export interface SettledExecution {
  readonly output: string;
  readonly mutationEvidence?: MutationEvidence;
}

/** The fields a nested row inside an agent group keeps. Those rows are compact
 *  and disclose no body (see AgentGroupBlock's ToolList), so captured output
 *  would never render. The durable mutation
 *  artifact is not a preview but the evidence that a durable write happened,
 *  so it travels with the replayed child. */
export function childRowDisplayFields(fields: ToolResultDisplayFields): ToolResultDisplayFields {
  return {
    ...(fields.exitCode !== undefined ? { exitCode: fields.exitCode } : {}),
    ...(fields.noMatch ? { noMatch: true } : {}),
    ...(fields.mutationEvidence !== undefined ? { mutationEvidence: fields.mutationEvidence } : {}),
    ...(fields.resultAction !== undefined ? { resultAction: fields.resultAction } : {}),
  };
}

const decodeMutationEvidence = Schema.decodeUnknownResult(MutationEvidenceSchema, { onExcessProperty: "error" });
const decodeResultAction = Schema.decodeUnknownOption(ToolResultActionSchema, { onExcessProperty: "error" });
const decodeAgentFailure = Schema.decodeUnknownResult(AgentFailureDisplaySchema, { onExcessProperty: "error" });

/** Where one `details` payload came from, named in the failure a malformed
 *  Flywheel-owned mutation raises so the producer is identifiable. */
export interface ToolResultIdentity {
  /** The tool a live result settles, or the fact type a durable replay reads. */
  readonly source: string;
  readonly toolUseId: string;
}

// `details` is the tool_result payload: writer-owned for our tools, but typed
// `unknown` at this boundary. Narrow each field so a malformed entry is skipped
// explicitly rather than mis-cast.

/** Exported for the derived-history tool-result meta reader
 *  (orchestration/session/conversation/transcript/tool-result-meta.ts), which narrows the same
 *  recorded `details` payload the live resolver reads. */
export function extractDisplayMeta(details: unknown, identity: ToolResultIdentity): ToolResultDisplayFields {
  const d = asRecord(details);
  if (!d) return {};
  const mutationEvidence = decodeOwnedMutationEvidence(d.mutationEvidence, identity);
  const resultAction = Option.getOrUndefined(decodeResultAction(d.resultAction));
  const agentFailure = decodeOwnedAgentFailure(d.agentFailure, identity);
  const exitCode = numberField(d, "exitCode");
  const ranMs = d.background === true ? undefined : numberField(d, "durationMs");
  return {
    ...(mutationEvidence !== undefined ? { mutationEvidence } : {}),
    ...(resultAction !== undefined ? { resultAction } : {}),
    ...(agentFailure !== undefined ? { agentFailure } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(d.noMatch === true ? { noMatch: true } : {}),
    ...(ranMs !== undefined ? { ranMs } : {}),
    ...(d.background === true ? { background: true } : {}),
  };
}

function decodeOwnedMutationEvidence(value: unknown, identity: ToolResultIdentity): MutationEvidence | undefined {
  if (value === undefined) return undefined;
  const decoded = decodeMutationEvidence(value);
  if (Result.isSuccess(decoded)) return decoded.success;
  throw new Error(`malformed mutationEvidence in ${identity.source} result details for ${identity.toolUseId}: ${decoded.failure.message}`);
}

function decodeOwnedAgentFailure(value: unknown, identity: ToolResultIdentity): AgentFailureDisplay | undefined {
  if (value === undefined) return undefined;
  const decoded = decodeAgentFailure(value);
  if (Result.isSuccess(decoded)) return decoded.success;
  throw new Error(`malformed agent failure in ${identity.source} result details for ${identity.toolUseId}: ${decoded.failure.message}`);
}

/** The end that a call's measured run time gives its row. The time of its
 *  recorded result is not that end: the results of one response are recorded
 *  together, after its slowest call. */
export function measuredEnd(timestamp: number, ranMs: number | undefined): Pick<ToolEntry, "endedAt"> {
  return ranMs === undefined ? {} : { endedAt: timestamp + ranMs };
}

/** True when the result reports work that continues after it: its streaming text
 *  outlives the row's settlement. Reads `details` without decoding an artifact. */
export function isBackgroundResult(details: unknown): boolean {
  return asRecord(details)?.background === true;
}

// Subagent completions ride token totals in the tool_result `details` payload
// (see subagent-result-resolver) so the completed agent header can show usage.
function agentTotalTokens(details: unknown): number | undefined {
  const d = asRecord(details);
  return d ? numberField(d, "totalTokens") : undefined;
}

function agentPartial(details: unknown): boolean {
  return asRecord(details)?.partial === true;
}

/** A handoff as `boundHandoff` prints it. A note on its contract can stand before it, and the notice of messages that
 *  the agent never read after it. */
const PRINTED_HANDOFF = /^\{\n[\s\S]*?\n\}$/m;

function handoffRecord(content: string | undefined): ReturnType<typeof asRecord> {
  if (content === undefined) return undefined;
  try { return asRecord(JSON.parse(content)); } catch { return undefined; }
}

/** What an agent's result says to a person: the summary of its handoff, or its text when it ended without one.
 *  Undefined for a handoff without a summary, such as an answer that a script reads. */
export function agentResultText(content: string): string | undefined {
  const handoff = handoffRecord(content) ?? handoffRecord(PRINTED_HANDOFF.exec(content)?.[0]);
  if (handoff === undefined) return redactSecrets(sanitizeExternalText(content));
  return typeof handoff.summary === "string" ? sanitizeExternalText(handoff.summary) : undefined;
}

/** A dispatch can return a handoff object or plain assistant text. A partial
 *  run without a handoff states the first sentence of its own text. */
export function agentResultSummary(content: string | undefined, partial = false): string | undefined {
  if (content === undefined || (!partial && handoffRecord(content) === undefined)) return undefined;
  const text = agentResultText(content);
  return text === undefined ? undefined : summaryLine(text);
}

function extractResultText(content: LlmToolOutputPart[] | undefined): string | undefined {
  if (!content) return undefined;
  const lines: string[] = [];
  for (const part of content) {
    if (part.type === "text") lines.push(part.text);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** Reader text replaces the model result. An explicit empty string leaves just the error headline. */
export function resultDisplayText(details: unknown): string | undefined {
  const display = asRecord(details)?.displayContent;
  if (typeof display === "string") return display;
  const text = asRecord(display)?.text;
  return typeof text === "string" && text.trim().length > 0 ? text : undefined;
}

/** The largest tool body a row carries inline. A larger body leaves the row
 *  with only its line count, and a client reads the body through the
 *  `outputBlockBody` query. */
export const LIVE_TOOL_BODY_BYTES = 2048;

/** A result text as a row shows it, measured once so that a row which states
 *  only its line count reads no body. A text that shows nothing has zero bytes. */
export interface ResultTextDigest {
  readonly bytes: number;
  readonly lines: number;
  /** A person's command keeps the end of its output, which its row shows without reading the text. */
  readonly tail?: OutputTail;
}

/** The end of a command's output as a person's row previews it: at most
 *  `TOOL_PREVIEW_LINE_LIMIT` lines and `LIVE_TOOL_BODY_BYTES` bytes. Show
 *  complete lines where possible, or the end of an oversized final line.
 *  `contentOmittedLines` counts the lines that the preview leaves out or shows
 *  only in part; it is absent when the preview is the whole output. */
export type OutputTail = Pick<ToolEntry, "contentOmittedLines"> & { readonly content: string };

export function outputTail(output: string): OutputTail {
  const terminator = output.endsWith("\n") ? "\n" : "";
  const end = output.length - terminator.length;
  let total = 1;
  for (let index = output.indexOf("\n"); index >= 0 && index < end; index = output.indexOf("\n", index + 1)) total += 1;
  // One extra UTF-16 unit tells us whether the bound split a line.
  const bytes = Buffer.from(output.slice(-LIVE_TOOL_BODY_BYTES - 1, end), "utf8");
  let start = Math.max(0, bytes.length + terminator.length - LIVE_TOOL_BODY_BYTES);
  while (start < bytes.length && (bytes.readUInt8(start) & 0xc0) === 0x80) start++;
  const partial = start > 0 && bytes[start - 1] !== 10;
  const lines = bytes.subarray(start).toString("utf8").split("\n");
  const complete = Math.min(TOOL_PREVIEW_LINE_LIMIT, lines.length - (partial ? 1 : 0));
  const content = lines.slice(-Math.max(1, complete)).join("\n") + terminator;
  const omitted = total - complete;
  return omitted > 0 ? { content, contentOmittedLines: omitted } : { content };
}

/** Measures `text`, already formatted by its contract's `formatResult`, as a row shows it. */
export function resultTextDigest(text: string): ResultTextDigest {
  const shown = shownResultText(text);
  return shown === undefined ? { bytes: 0, lines: 0 } : { bytes: Buffer.byteLength(shown, "utf8"), lines: shown.split("\n").length };
}

/** Live, reopened and nested rows share one outcome. A successful write
 *  discloses its text instead of a receipt. A failed write discloses only
 *  the error. Messages keep their text beside the delivery status. A digest
 *  stands for a text over `LIVE_TOOL_BODY_BYTES` as its contract formats it:
 *  the row states its line count instead of its content. */
export function selectToolResultBody(
  contract: ToolDisplay,
  invocationBody: ToolEntry["invocationBody"],
  ok: boolean,
  resultContent: string | ResultTextDigest | undefined,
  executionOutput: string | ResultTextDigest | undefined,
  meta: Pick<ToolResultDisplayFields, "background" | "mutationEvidence"> | undefined,
): Pick<ToolEntry, "invocationBody" | "content" | "contentOmittedLines"> {
  if (invocationBody && meta?.mutationEvidence) return {};
  if (invocationBody && ok) return { invocationBody };
  const content = selectToolResultContent(contract, resultContent, executionOutput, meta?.background);
  return {
    ...(invocationBody && contract.targetSession ? { invocationBody } : {}),
    ...(content === undefined ? {} : typeof content === "string" ? { content } : { contentOmittedLines: content.lines }),
  };
}

/** Select and sanitize the recorded text for an ordinary result. Dedicated
 *  views such as file changes and questions supply their own evidence. */
function selectToolResultContent(
  contract: ToolDisplay,
  resultContent: string | ResultTextDigest | undefined,
  executionOutput: string | ResultTextDigest | undefined,
  background: boolean | undefined,
): string | ResultTextDigest | undefined {
  if (!(contract.preservesResultContent ?? ordinaryToolRow(contract))) return undefined;
  // Background shell management acknowledgements are not execution output.
  const selected = contract.resultContentFromExecutionOutput && (background === true || executionOutput !== undefined)
    ? executionOutput
    : resultContent;
  if (typeof selected !== "string") return selected?.bytes ? selected : undefined;
  if (!selected) return undefined;
  return shownResultText(contract.formatResult?.(selected) ?? selected);
}

function shownResultText(text: string): string | undefined {
  const shown = redactSecrets(sanitizeExternalText(text));
  return shown.trim().length > 0 ? shown : undefined;
}

/** The name of what a call addressed, which its result states under
 *  `details.targetName`: the display name of a session, the title or URL of
 *  a web page, or the model that answered a script's model call. For a web request of a script it is the status and size of what
 *  the address gave. The call itself carries only an id or an address. The display of the tool
 *  places the name in the row, live and reopened (PI-INTERACTION-222). Exported for the derived-history tool-result meta reader. */
export function resultTargetName(details: unknown): string | undefined {
  const name = asRecord(details)?.targetName;
  return typeof name === "string" ? singleLine(sanitizeExternalText(name)) || undefined : undefined;
}

/** The line an ok result states when its work now waits instead of being
 *  done, such as a message its recipient holds, under `details.statusMessage`.
 *  Its row settles as waiting with that line, not as completed. Exported for
 *  the derived-history tool-result meta reader. */
export function resultStatusMessage(details: unknown): string | undefined {
  const message = asRecord(details)?.statusMessage;
  return typeof message === "string" ? singleLine(sanitizeExternalText(message)) || undefined : undefined;
}

/** Whether an ok result read a short-form tool's contract, which dispatch states under `details.contractRead`
 *  (PI-AGENT-131). Exported for the derived-history tool-result meta reader. */
export function resultReadContract(details: unknown): boolean {
  return asRecord(details)?.contractRead === true;
}

/** Patches the presentation of a row from what its result states. */
function presentResult(builder: StructuredOutputBuilder, tracked: PlacedTool, toolUseId: string, stated: Partial<ToolEntry>): void {
  if (tracked.kind !== "standalone") return;
  const index = builder.toolBlockIndex(toolUseId);
  if (index !== undefined && builder.getBlocks()[index]?.kind === "tool") builder.patchTool(index, stated);
}

export function resolveTrackedToolResult(
  builder: StructuredOutputBuilder,
  tracked: PlacedTool,
  toolUseId: string,
  outcome: ToolOutcome,
  executionCwd: string,
  rawContent?: LlmToolOutputPart[],
  details?: unknown,
  executionOutputTail?: string,
  settled?: SettledExecution,
): void {
  const rawMeta: ToolResultDisplayFields = {
    ...extractDisplayMeta(details, { source: tracked.toolName, toolUseId }),
    ...(settled?.mutationEvidence ? { mutationEvidence: settled.mutationEvidence } : {}),
  };
  const displayMeta = rawMeta.mutationEvidence !== undefined
    ? { ...rawMeta, mutationEvidence: mutationEvidenceSummaryDisplayPaths(rawMeta.mutationEvidence, executionCwd) }
    : rawMeta;
  const waiting = outcome === "ok" ? resultStatusMessage(details) : undefined;
  switch (tracked.kind) {
    case "agent":
      resolveAgentResult(builder, tracked, outcome, rawContent, details, displayMeta);
      break;
    case "standalone":
      resolveStandaloneResult(builder, tracked, toolUseId, outcome, rawContent, displayMeta, executionOutputTail, waiting, outcome === "ok" || outcome === "error" ? resultDisplayText(details) : undefined);
      break;
  }
  const targetName = resultTargetName(details);
  if (targetName !== undefined && tracked.kind === "standalone" && tracked.input) {
    presentResult(builder, tracked, toolUseId, resolveToolRowPresentation(tracked.toolName, tracked.input, executionCwd, { targetDescription: targetName }));
  }
  const images = resultImages(rawContent);
  if (images.length > 0) presentResult(builder, tracked, toolUseId, imageRowFields(images));
  if (outcome === "ok" && resultReadContract(details)) presentResult(builder, tracked, toolUseId, contractReadRow(tracked.toolName));
}

function resolveAgentResult(
  builder: StructuredOutputBuilder,
  tracked: Extract<PlacedTool, { kind: "agent" }>,
  outcome: ToolOutcome,
  rawContent: LlmToolOutputPart[] | undefined,
  details: unknown,
  displayMeta: ToolResultDisplayFields,
): void {
  const durationMs = Date.now() - tracked.spawnedAt;
  if (outcome === "interrupted") {
    // Interrupted status renders its own "Interrupted" label; passing it as
    // the description would clobber the goal text and duplicate the label.
    builder.interruptAgent(tracked.agentId, durationMs);
  } else if (outcome === "cancelled" || outcome === "stopped") {
    builder.cancelAgent(tracked.agentId, durationMs, outcome);
  } else if (outcome === "error" || outcome === "blocked") {
    // "blocked" is unreachable for agent dispatch tools (only the handoff tool
    // returns wait-states); if one ever arrives, failing the group is the
    // loudest safe rendering.
    const rawText = extractErrorText(rawContent) ?? "Unknown error";
    builder.errorAgent(tracked.agentId, resolveAgentFailureDisplay(rawText, displayMeta.agentFailure));
  } else {
    const totalTokens = agentTotalTokens(details);
    const summary = agentResultSummary(extractResultText(rawContent), agentPartial(details));
    builder.completeAgent(tracked.agentId, durationMs, {
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(agentPartial(details) ? { partial: true } : {}),
    });
  }
}


function resolveStandaloneResult(
  builder: StructuredOutputBuilder,
  tracked: Extract<PlacedTool, { kind: "standalone" }>,
  toolUseId: string,
  outcome: ToolOutcome,
  rawContent: LlmToolOutputPart[] | undefined,
  displayMeta: ToolResultDisplayFields,
  executionOutputTail: string | undefined,
  waiting: string | undefined,
  displayText: string | undefined,
): void {
  const index = builder.toolBlockIndex(toolUseId);
  if (index === undefined) return;
  const block = builder.getBlocks()[index];
  if (block?.kind !== "tool") return;
  const contract = getToolDisplay(tracked.toolName);
  const body = selectToolResultBody(contract, block.invocationBody, outcome === "ok",
    displayText ?? extractResultText(rawContent), executionOutputTail, displayMeta);
  if (contract.fileChangeKind || displayMeta.mutationEvidence !== undefined) {
    builder.patchTool(index, { proposedDiff: undefined, invocationBody: undefined,
      ...(displayMeta.mutationEvidence !== undefined ? { mutationEvidence: displayMeta.mutationEvidence } : {}) });
  } else if (block.invocationBody && !body.invocationBody) {
    builder.patchTool(index, { invocationBody: undefined });
  }
  if (displayMeta.ranMs !== undefined) builder.patchTool(index, measuredEnd(block.timestamp, displayMeta.ranMs));
  const { content } = body;
  if (content !== undefined && outcome !== "error") builder.finalizeStandaloneTool(index, { content });
  if (outcome === "interrupted") {
    builder.interruptTool(index);
  } else if (outcome === "blocked") {
    // A wait-state result (e.g. the handoff subagent gate). The full
    // message is user-facing context, so it renders as an injected system
    // message (header + bordered body); the row keeps a one-line summary.
    const text = extractResultText(rawContent) ?? "";
    builder.blockTool(index, blockedStatusLine(text));
    builder.pushUserMessage(blockedNotice(text), Date.now(), false, true);
  } else if (outcome === "error" || outcome === "cancelled" || outcome === "stopped") {
    const rawText = extractErrorText(rawContent) ?? "Unknown error";
    // A conversation result may already have set the row to error with the model text.
    // Settle its reader body with the headline, including an explicit empty body.
    builder.errorTool(index, launderToolError(rawText), {
      ...failureEvidence(displayMeta),
      ...(outcome === "error" && (content !== undefined || displayText !== undefined) ? { content } : {}),
    });
  } else {
    const settled = verifiedCompletionMeta(contract, rawContent, displayMeta, content);
    if (waiting === undefined) builder.completeTool(index, settled);
    else builder.patchTool(index, { ...settled, status: "blocked", statusMessage: waiting });
  }
}

function failureEvidence(displayMeta: ToolResultDisplayFields): Partial<ToolEntry> {
  return {
    ...(displayMeta.mutationEvidence !== undefined ? { mutationEvidence: displayMeta.mutationEvidence } : {}),
    ...(displayMeta.exitCode !== undefined ? { exitCode: displayMeta.exitCode } : {}),
    ...(displayMeta.resultAction !== undefined ? { resultAction: displayMeta.resultAction } : {}),
  };
}

function verifiedCompletionMeta(
  contract: ToolDisplay,
  rawContent: LlmToolOutputPart[] | undefined,
  displayMeta: ToolResultDisplayFields,
  content: string | undefined,
): Omit<ToolResultDisplayFields, "ranMs"> & Partial<Pick<ToolEntry, "content" | "filetype" | "linkUri" | "fileChangeKind" | "proposedDiff" | "invocationBody">> {
  const linkUri = contract.resultLinkUri?.(rawContent);
  if (contract.fileChangeKind) {
    return {
      proposedDiff: undefined,
      invocationBody: undefined,
      content: undefined,
      filetype: undefined,
      ...(displayMeta.mutationEvidence !== undefined ? { mutationEvidence: displayMeta.mutationEvidence } : {}),
      ...(displayMeta.exitCode !== undefined ? { exitCode: displayMeta.exitCode } : {}),
      ...(displayMeta.resultAction !== undefined ? { resultAction: displayMeta.resultAction } : {}),
    };
  }
  const { ranMs: _ranMs, ...shown } = displayMeta;
  return {
    ...(displayMeta.mutationEvidence !== undefined ? { filetype: undefined } : {}),
    ...shown,
    ...(content ? { content } : {}),
    ...(linkUri ? { linkUri } : {}),
  };
}
