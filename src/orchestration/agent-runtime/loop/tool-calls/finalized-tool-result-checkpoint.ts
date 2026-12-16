import { Schema } from "effect";
import { toTextParts } from "../../../../infra/providers/llm/tool-output-part-schema.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { extractToolContentFact } from "../../../../infra/substrate/runtime-facts/tool-content-extraction.js";
import { hydrateToolContentFact } from "../../../../infra/substrate/store/tool-content-hydration.js";
import { createRuntimeEvent } from "../../../../infra/substrate/runtime-facts/runtime-event-factory.js";
import { mapRuntimeEventToSessionRuntimeFacts } from "../../../../infra/substrate/runtime-facts/runtime-fact-mapper.js";
import {
  InFlightSwapConflictError,
  type AsyncEventStateReadSurface,
  type AsyncEventWriter,
  type GuardedEventStoreAppend,
  type InFlightRecord,
  type InFlightWrite,
} from "../../../../infra/substrate/store/event-store-types.js";
import { toolResultMessages } from "../turn/agent-state.js";
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js";
import type { ConversationTree } from "../../../session/conversation/tree/conversation-tree.js";
import { currentToolState } from "../../../session/conversation/conversation-projection.js";
import { recoverProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js";
import { parseSessionRuntimeFact, type SessionRuntimeFact } from "../../../session/runtime-facts/session-runtime-event-types.js";
import { prepareSessionFactAppend, type SessionFactWriter } from "../../../session/persistence/session-fact-writer.js";
import { enforceTurnBudget } from "../../tools/results/truncation.js";
import { turnBudgetChars } from "../../compaction/compaction-policy.js";
import { openToolExchangeSuffix } from "../../../session/conversation/tree/conversation-tree-context.js";
import { recoveredToolResultEntryId } from "../../../session/conversation/indexes/recovered-result-ids.js";
import { decodeLegacyFinalizedToolResultCheckpoint, decodeRecoverableCheckpoint, FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND, FinalizedToolResultCheckpointSchema, StoredImageFinalizedToolResultCheckpointSchema, type FinalizedToolResultCheckpoint, type RecoverableCheckpoint } from "../../../session/history/finalized-tool-result-checkpoint-schema.js";
import { planStoredImages, readStoredContent, readStoredImages } from "../../../../infra/substrate/stored-images.js";
import { buildSessionContent, stageSessionContentBatches, type SessionContentNodeRow } from "../../../../infra/substrate/session-content.js";
import type { ToolStateReference } from "../../../../infra/substrate/session-content-schema.js";
import type { AgentLoopPersistence } from "../../agent-loop-types.js";
import type { ToolContext, ToolResult, ToolStateBatch } from "../../tools/types.js";

const decodeCheckpoint = Schema.decodeUnknownSync(FinalizedToolResultCheckpointSchema, { onExcessProperty: "error" });
const decodeStoredImageCheckpoint = Schema.decodeUnknownSync(StoredImageFinalizedToolResultCheckpointSchema, { onExcessProperty: "error" });
const log = Log.create({ service: "finalized-tool-result-checkpoint" });

/** One snapshot and policy per logical tool per dispatcher. Do not give a tool
 *  the tree, the branch selector, or a way to read another tool's values. */
export function createToolStateAccess(committedTree: AgentLoopPersistence["committedTree"], context: ToolContext) {
  if (!committedTree || !context.sessionEventWriter) return undefined;
  const batches = new Map<string, Promise<ToolStateBatch>>();
  return (name: string): NonNullable<ToolContext["openToolState"]> => (initialize) => {
    const owner = context.toolNames?.logical(name) ?? name;
    const opened = batches.get(owner);
    if (opened) return opened;
    // A snapshot that meets a failed page reads a fresh committed tree; the
    // policy starts only from a snapshot that read through.
    const batch = recoverProjectionPages(async () => currentToolState(await committedTree(), owner)).then((snapshot): ToolStateBatch => {
      const reserve = initialize(snapshot);
      return { snapshot, reserve: (changes) => reserve(changes) ? { owner, changes } : undefined };
    });
    batches.set(owner, batch);
    return batch;
  };
}

/** Reserve synchronously in completion order, before staging can yield to a
 *  sibling. Only the reference survives into the checkpoint and history. */
export async function stageToolState(result: ToolResult, writer: SessionFactWriter | undefined): Promise<{ result: ToolResult; toolState?: ToolStateReference }> {
  const { reserveToolState, ...output } = result;
  if (!reserveToolState || output.outcome !== "ok" || output.deferCompletion) return { result: output };
  const decision = reserveToolState();
  if ("refusal" in decision) {
    const notice = `${decision.refusal}\n\n`;
    const content = typeof output.content === "string" ? notice + output.content : [...toTextParts(notice), ...output.content];
    return { result: { ...output, outcome: "error", content, ...(output.fullContent === undefined ? {} : { fullContent: notice + output.fullContent }) } };
  }
  if (!writer) throw new Error("Tool state requires a session writer");
  const content = await buildSessionContent(JSON.stringify(decision.changes), nodes => writer.stageSessionContentNodes(nodes));
  return { result: output, toolState: { type: "tool_state_reference", owner: decision.owner, content } };
}

export interface FinalizedToolResultCheckpointToken {
  readonly key: string;
  readonly raw: string;
}

/** Stores one strict finalized display result under its canonical tool-use ID
 * and returns the exact compare-and-swap token persistence wrote. */
export async function checkpointFinalizedToolResult(
  writer: SessionFactWriter | undefined,
  checkpoint: Omit<FinalizedToolResultCheckpoint, "version" | "details" | "turnBudgetChars" | "contextWindowTokens"> & { readonly turnBudgetChars: number; readonly details?: unknown },
): Promise<FinalizedToolResultCheckpointToken | null> {
  if (!writer) return null;
  const parsed = checkpoint.content.some((part) => part.type === "image")
    ? decodeStoredImageCheckpoint({ ...checkpoint, version: 3, content: await storeImages(writer, checkpoint.content) })
    : decodeCheckpoint({ ...checkpoint, version: 2 });
  const key = checkpointKey(parsed.conversationId, parsed.toolUseId);
  const raw = JSON.stringify(parsed);
  await writer.putInFlight(FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND, key, parsed);
  return { key, raw };
}

/** The content with each image a reference whose tree this stages first in
 *  the writer's session, so the cell stays small. */
async function storeImages(writer: SessionFactWriter, content: FinalizedToolResultCheckpoint["content"]) {
  const nodes: SessionContentNodeRow[] = [];
  const stored = planStoredImages(content, nodes);
  await stageSessionContentBatches(nodes, (batch) => writer.stageSessionContentNodes(batch));
  return stored;
}

interface RecoverFinalizedToolResultCheckpointsOptions {
  readonly conversationId: string;
  readonly sessionId: string;
  readonly store: AsyncEventStateReadSurface;
  readonly writer: AsyncEventWriter;
  readonly tree: ConversationTree;
  readonly projectRoot?: string;
}

interface StoredCheckpoint {
  readonly checkpoint: RecoverableCheckpoint;
  readonly row: InFlightRecord;
}

/** The durable evidence recovery still owes. A recorded session result alone
 * does not close a tool exchange in its canonical conversation. */
export function finalizedToolResultRecoveryNeeds(checkpoint: Pick<RecoverableCheckpoint, "toolUseId" | "executionOutputTail">, evidence: {
  readonly results: ReadonlySet<string>;
  readonly executionOutput: ReadonlySet<string>;
  readonly derivatives: Pick<ReadonlySet<string>, "has">;
}) {
  return {
    result: !evidence.results.has(checkpoint.toolUseId),
    executionOutput: checkpoint.executionOutputTail !== undefined && !evidence.executionOutput.has(checkpoint.toolUseId),
    derivative: !evidence.derivatives.has(checkpoint.toolUseId),
  };
}

/** Converts strict finalized-result cells into the ordinary result facts and
 * conversation messages used by replay. Missing evidence and its exact-raw
 * cell retirements share one transaction. Existing result facts are reused,
 * and this path never has access to tool handlers. Returns the conversation
 * messages that the recovery committed, in branch order. */
export async function recoverFinalizedToolResultCheckpoints(
  input: RecoverFinalizedToolResultCheckpointsOptions,
): Promise<readonly ConversationMessage[]> {
  const { createMutationEvidenceRecovery } = await import("../../../session/history/mutation-evidence-recovery.js");
  const options = { ...input, store: createMutationEvidenceRecovery(input.store, input.writer).reader };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const checkpoints = await readCheckpoints(options.store, options.sessionId, options.conversationId);
    if (checkpoints.length === 0) return [];
    const { appends, messages } = await buildRecoveryAppends(options, checkpoints);
    if (appends.length === 0) {
      if (await retireAlreadyRecorded(options, checkpoints)) return [];
      if (attempt === 1) {
        const first = checkpoints[0];
        if (!first) throw new Error("Finalized result recovery lost its checkpoint set");
        throw new InFlightSwapConflictError(
          options.sessionId,
          FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND,
          first.row.key,
        );
      }
      continue;
    }
    try {
      const result = await options.writer.appendBatchGuarded(withRetirements(appends, checkpoints));
      if (result.kind === "stored") return messages;
      if (attempt === 0) continue;
      throw new Error("Finalized tool result recovery stayed sequence-contended", { cause: result.conflict });
    } catch (cause) {
      if (attempt === 0 && cause instanceof InFlightSwapConflictError) continue;
      throw cause;
    }
  }
  throw new Error("Finalized tool result recovery ended without an outcome");
}

/** A cell is a checkpoint another process must be able to finish, so one this
 *  release cannot decode is one it cannot finish: an older binary wrote it in
 *  a shape whose contract no longer exists. The cell is reported and left
 *  exactly as it is, never guessed at, and it does not stop the cells this
 *  release does understand from recovering (ARCH-SUBSTRATE-013). */
async function readCheckpoints(store: AsyncEventStateReadSurface, sessionId: string, conversationId: string): Promise<StoredCheckpoint[]> {
  const checkpoints: StoredCheckpoint[] = [];
  for (const row of await store.readInFlight(sessionId, FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND, `${conversationId}:`)) {
    let checkpoint: RecoverableCheckpoint;
    try {
      checkpoint = await hydrateCheckpoint(store, sessionId, decodeRecoverableCheckpoint(row.payload));
    } catch (error) {
      log.warn("finalized tool result checkpoint is unreadable; leaving it in place", {
        sessionId, key: row.key, kind: error instanceof Error ? error.name : "unknown",
      });
      continue;
    }
    if (checkpoint.conversationId === conversationId) checkpoints.push({ row, checkpoint });
  }
  return checkpoints.sort((left, right) => left.checkpoint.registrationOrdinal - right.checkpoint.registrationOrdinal);
}

/** Prove each cell's content before a damaged reference can abort the shared append. */
async function hydrateCheckpoint(store: AsyncEventStateReadSurface, sessionId: string, checkpoint: ReturnType<typeof decodeRecoverableCheckpoint>): Promise<RecoverableCheckpoint> {
  if (!("version" in checkpoint)) return checkpoint;
  if (checkpoint.toolState) await readStoredContent(store, sessionId, checkpoint.toolState.content);
  if (checkpoint.version !== 3) return checkpoint;
  return { ...checkpoint, content: await readStoredImages(store, sessionId, checkpoint.content) };
}

async function readRecoveryEvidence(options: RecoverFinalizedToolResultCheckpointsOptions, toolUseIds: readonly string[]) {
  const evidence = await readSessionRecoveryEvidence(options, toolUseIds);
  const { branchEvidence } = await options.tree.getState();
  return { ...evidence, derivatives: { has: (toolUseId: string) => branchEvidence.hasResult(toolUseId, "any-branch") } };
}

async function readSessionRecoveryEvidence(options: Pick<RecoverFinalizedToolResultCheckpointsOptions, "store" | "sessionId">, toolUseIds: readonly string[]) {
  const existingResults = new Set<string>();
  const existingExecutionOutput = new Set<string>();
  const slice = await options.store.readSlice({
    aggregateId: `session:${options.sessionId}`,
    types: ["tool.result.recorded", "tool.execution_output.recorded"],
    toolUseIds,
  });
  for (const stored of slice.facts) {
    // oxlint-disable-next-line eslint/no-throw-literal -- boundary: preserve the narrowed durable-row Error and its identity
    if (stored instanceof Error) throw stored;
    const event = hydrateToolContentFact(stored, slice.toolContent);
    const fact = parseSessionRuntimeFact({ type: event.type, version: event.version, actor: event.actor, payload: event.payload });
    if (fact.type === "tool.result.recorded") existingResults.add(fact.payload.toolUseId);
    if (fact.type === "tool.execution_output.recorded") existingExecutionOutput.add(fact.payload.toolUseId);
  }

  return { results: existingResults, executionOutput: existingExecutionOutput };
}

/** Bare-key cells written before 2026-10-17 lack conversation metadata.
 * Retire only when their result and canonical derivative prove completion.
 * Opens and disposes each recovery-only tree through the caller's factory.
 * Remove this conversion after 2027-04-17. */
export async function retireLegacyFinalizedToolResultCheckpoints(options: {
  readonly sessionId: string;
  readonly store: AsyncEventStateReadSurface;
  readonly writer: AsyncEventWriter;
  readonly conversationIds: ReadonlySet<string>;
  readonly openConversation: (conversationId: string) => Promise<ConversationTree | null>;
}): Promise<void> {
  const cells = await options.store.readInFlight(options.sessionId, FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND);
  const legacy = cells.flatMap((row) => {
    if (typeof row.payload === "object" && row.payload !== null && "conversationId" in row.payload) return [];
    try {
      const checkpoint = decodeLegacyFinalizedToolResultCheckpoint(row.payload);
      if (checkpoint.toolUseId === row.key) return [{ row, checkpoint }];
    } catch {
      log.warn("historical finalized result checkpoint is unreadable; leaving it in place", { sessionId: options.sessionId, key: row.key });
    }
    return [];
  });
  if (legacy.length === 0) return;
  const derivatives = new Set<string>();
  for (const conversationId of options.conversationIds) {
    const tree = await options.openConversation(conversationId);
    if (!tree) continue;
    try {
      const { branchEvidence } = await tree.getState();
      for (const { checkpoint } of legacy) {
        if (branchEvidence.hasResult(checkpoint.toolUseId, "any-branch")) derivatives.add(checkpoint.toolUseId);
      }
    } finally { tree.dispose(); }
  }
  const evidence = await readSessionRecoveryEvidence(options, legacy.map(({ checkpoint }) => checkpoint.toolUseId));
  const completed = legacy.filter(({ checkpoint }) =>
    evidence.results.has(checkpoint.toolUseId) && derivatives.has(checkpoint.toolUseId)
    && (checkpoint.executionOutputTail === undefined || evidence.executionOutput.has(checkpoint.toolUseId)));
  if (completed.length === 0) return;
  await options.writer.swapInFlightBatch(options.sessionId, completed.map(({ row }) => ({
    op: "swap", kind: FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND, key: row.key, expectedRaw: row.raw, payload: null,
  })));
}

async function buildRecoveryAppends(
  options: RecoverFinalizedToolResultCheckpointsOptions,
  checkpoints: readonly StoredCheckpoint[],
): Promise<{ readonly appends: GuardedEventStoreAppend[]; readonly messages: readonly ConversationMessage[] }> {
  let sessionSeq = await options.store.aggregateSeq(`session:${options.sessionId}`) + 1;
  const evidence = await readRecoveryEvidence(options, checkpoints.map(({ checkpoint }) => checkpoint.toolUseId));
  const appends: GuardedEventStoreAppend[] = [];
  for (const { checkpoint } of checkpoints) {
    const needs = finalizedToolResultRecoveryNeeds(checkpoint, evidence);
    if (needs.executionOutput) {
      appends.push(toSessionAppend(options.sessionId, executionOutputFact(checkpoint), sessionSeq));
      sessionSeq += 1;
      evidence.executionOutput.add(checkpoint.toolUseId);
    }
    if (needs.result) {
      appends.push(toSessionAppend(options.sessionId, resultFact(checkpoint), sessionSeq));
      sessionSeq += 1;
      evidence.results.add(checkpoint.toolUseId);
    }
  }

  const openExchange = openToolExchangeSuffix(options.tree.lastExchange());
  const currentToolUseIds = openExchange?.toolUseIds ?? new Set<string>();
  const recoverable = checkpoints
    .map(({ checkpoint }) => checkpoint)
    .filter((checkpoint) => {
      if (checkpoint.parentToolUseId !== undefined || !finalizedToolResultRecoveryNeeds(checkpoint, evidence).derivative) return false;
      if (currentToolUseIds.has(checkpoint.toolUseId)) return true;
      log.warn("finalized tool result checkpoint is stale for the current open exchange; retaining session evidence only", {
        sessionId: options.sessionId,
        toolUseId: checkpoint.toolUseId,
      });
      return false;
    });
  const replacements = await enforceTurnBudget(recoverable.map((checkpoint) => ({
    toolUseId: checkpoint.toolUseId,
    toolName: checkpoint.toolName,
    exempt: checkpoint.budgetExempt,
    content: checkpoint.content,
    ...(checkpoint.fullContentPath ? { fullContentPath: checkpoint.fullContentPath } : {}),
  })), {
    budgetChars: recordedTurnBudgetChars(recoverable[0]),
    executionCwd: options.projectRoot ?? ".",
    projectRoot: options.projectRoot ?? ".",
    artifactScopeId: options.sessionId,
  });
  const replacementById = new Map(replacements.map((replacement) => [replacement.toolUseId, replacement.content]));
  const messages = recoverable
    .flatMap((checkpoint) => toolResultMessages([{
      ...checkpoint,
      content: replacementById.get(checkpoint.toolUseId) ?? checkpoint.content,
    }]));
  const conversation = await options.tree.prepareMessagesAppend(messages.map((message) => ({
    id: recoveredToolResultEntryId(options.conversationId, message.toolUseId),
    message,
  })));
  appends.push(...conversation);
  return { appends, messages };
}

/** The bound the batch ran under, so recovery replays it (ARCH-CONTEXT-029). */
function recordedTurnBudgetChars(checkpoint: RecoverableCheckpoint | undefined): number {
  return checkpoint?.turnBudgetChars ?? turnBudgetChars(checkpoint?.contextWindowTokens);
}

function resultFact(checkpoint: RecoverableCheckpoint): SessionRuntimeFact {
  const [fact] = mapRuntimeEventToSessionRuntimeFacts(createRuntimeEvent("tool.result.recorded", {
    tool_use_id: checkpoint.toolUseId,
    content: checkpoint.content,
    outcome: checkpoint.outcome,
    ...(checkpoint.details != null ? { details: checkpoint.details } : {}),
    ...(checkpoint.modelRequestId ? { model_request_id: checkpoint.modelRequestId } : {}),
    ...(checkpoint.parentToolUseId ? { parent_tool_use_id: checkpoint.parentToolUseId } : {}),
    ...(checkpoint.contentTruncated !== undefined ? { content_truncated: checkpoint.contentTruncated } : {}),
    ...(checkpoint.originalContentBytes !== undefined ? { original_content_bytes: checkpoint.originalContentBytes } : {}),
    ...(checkpoint.originalContentSha256 ? { original_content_sha256: checkpoint.originalContentSha256 } : {}),
    ...(checkpoint.fullContentPath ? { full_content_path: checkpoint.fullContentPath } : {}),
    ...(checkpoint.semanticOutputTruncated !== undefined ? { semantic_output_truncated: checkpoint.semanticOutputTruncated } : {}),
    ...(checkpoint.byteOutputTruncated !== undefined ? { byte_output_truncated: checkpoint.byteOutputTruncated } : {}),
  }));
  if (!fact || fact.type !== "tool.result.recorded") throw new Error("Finalized result recovery did not produce a result fact");
  return fact;
}

function executionOutputFact(checkpoint: RecoverableCheckpoint): SessionRuntimeFact {
  const mutationEvidence = "version" in checkpoint ? checkpoint.details?.mutationEvidence : undefined;
  const [fact] = mapRuntimeEventToSessionRuntimeFacts(createRuntimeEvent("tool.execution_output.recorded", {
    tool_use_id: checkpoint.toolUseId,
    output: checkpoint.executionOutputTail ?? "",
    ...(mutationEvidence ? { mutationEvidence } : {}),
    ...(checkpoint.modelRequestId ? { model_request_id: checkpoint.modelRequestId } : {}),
    ...(checkpoint.parentToolUseId ? { parent_tool_use_id: checkpoint.parentToolUseId } : {}),
  }));
  if (!fact || fact.type !== "tool.execution_output.recorded") throw new Error("Finalized result recovery did not produce an execution-output fact");
  return fact;
}

function toSessionAppend(sessionId: string, fact: SessionRuntimeFact, expectedSeq: number): GuardedEventStoreAppend {
  const extracted = extractToolContentFact(fact);
  return { ...prepareSessionFactAppend(sessionId, extracted.fact, extracted.contentRows), expectedSeq };
}

function withRetirements(
  appends: readonly GuardedEventStoreAppend[],
  checkpoints: readonly StoredCheckpoint[],
): GuardedEventStoreAppend[] {
  const last = appends.length - 1;
  const swaps = checkpoints.map(({ row }): InFlightWrite => ({
    op: "swap",
    kind: FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND,
    key: row.key,
    expectedRaw: row.raw,
    payload: null,
  }));
  return appends.map((append, index) => index === last ? { ...append, inFlight: swaps } : append);
}

async function retireAlreadyRecorded(
  options: RecoverFinalizedToolResultCheckpointsOptions,
  checkpoints: readonly StoredCheckpoint[],
): Promise<boolean> {
  return options.writer.swapInFlightBatch(options.sessionId, checkpoints.map(({ row }) => ({
    op: "swap",
    kind: FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND,
    key: row.key,
    expectedRaw: row.raw,
    payload: null,
  })));
}

export function finalizedToolResultCheckpointSwaps(
  calls: readonly { readonly checkpoint?: { readonly key: string; readonly raw: string } }[],
): readonly { readonly kind: typeof FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND; readonly key: string; readonly expectedRaw: string }[] {
  return calls.flatMap((call) => call.checkpoint ? [{
    kind: FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND,
    key: call.checkpoint.key,
    expectedRaw: call.checkpoint.raw,
  }] : []);
}

function checkpointKey(conversationId: string, toolUseId: string): string {
  return `${conversationId}:${toolUseId}`;
}
