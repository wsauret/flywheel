import type { EmitFn } from "../../../infra/substrate/events/event-bus.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { truncateField } from "./truncate-field.js"
import {
  createToolExecutionProjection,
  TOOL_EXECUTION_FACT_TYPES,
  toolExecutionTimelineFromProjection,
} from "../runtime-facts/tool-execution-projection.js"
import type { EventProjection } from "../../../infra/substrate/projection/event-projection.js"
import { recoverProjectionPages } from "../../../infra/substrate/projection/projection-pages.js"
import type { SessionRuntimeFact } from "../runtime-facts/session-runtime-event-types.js"
import type { SessionToolExecutionStore, ToolExecutionEntry, ToolExecutionState } from "../runtime-facts/tool-execution-types.js"
import type { SessionFactWriter } from "./session-fact-writer.js"

const MAX_FIELD_BYTES = 4096

const TOOL_EXECUTION_EVENT_TYPE_SET: ReadonlySet<string> = new Set(TOOL_EXECUTION_FACT_TYPES)

interface SessionToolExecutionStoreDeps {
  sessionId: string
  projectionReader: AsyncEventReadSurface
  /** The session's tool-execution projection when the caller already holds
   *  it, such as an activation whose completion sweep read the same calls:
   *  the calls then fold once for both. */
  projection?: EventProjection<ToolExecutionState>
  emitter?: EmitFn
}

export function createSessionToolExecutionStore(
  deps: SessionToolExecutionStoreDeps,
): SessionToolExecutionStore {
  const { sessionId, emitter } = deps
  const projection = deps.projection ?? createToolExecutionProjection(deps.projectionReader, sessionId)
  let disposed = false

  async function applyStoredFact(stored: StoredFact): Promise<void> {
    if (disposed) return
    // Only a tool fact needs a fold and a trace. The projection reads for no
    // other fact.
    if (!TOOL_EXECUTION_EVENT_TYPE_SET.has(stored.type)) return
    // Whether the fold already holds this fact, decided before the fold
    // awaits: another holder of the shared projection can fold the fact
    // meanwhile, and the state after would then hide the transition this
    // fact makes. Facts fold in position order. Every tool fact names its
    // call, and the fold rejects one that does not.
    const foldedBefore = projection.getPosition() >= stored.position
    const toolUseId = stored.payload.toolUseId
    // The fact is committed: a fold that meets a failed page folds the facts
    // again through it, and the trace still follows (ARCH-SUBSTRATE-037).
    const entry = await recoverProjectionPages(async () => {
      const after = await projection.apply(stored)
      return typeof toolUseId === "string" ? after.tools[toolUseId] : undefined
    })
    if (!emitter || !entry || foldedBefore) return
    switch (stored.type) {
      case "tool.input.completed":
      case "tool.runtime_invocation.recorded":
        if (entry.callEventId !== stored.id) return
        emitTraceStarted(entry)
        return
      case "tool.validation.failed":
        if (entry.validationEventId !== stored.id) return
        emitTraceStarted(entry)
        emitTraceCompleted(entry)
        return
      case "tool.result.recorded":
        // A repeat can be the first push after reopening. The first result
        // remains the evidence, even when the pre-apply state was empty.
        if (entry.resultEventId !== stored.id) return
        emitTraceCompleted(entry)
        return
      default:
        return
    }
  }

  async function loadTimeline(scope?: "unfinished"): Promise<ToolExecutionEntry[]> {
    return recoverProjectionPages(async () => {
      const state = await projection.replay()
      return toolExecutionTimelineFromProjection(state, scope)
    })
  }

  function emitTraceStarted(entry: ToolExecutionEntry): void {
    if (entry.traceKind === "subagent") {
      const description = String(entry.input?.description ?? entry.input?.task ?? entry.toolName)
      const prompt = truncateField(entry.input?.prompt ?? entry.input?.task ?? "", MAX_FIELD_BYTES)
      emitter?.("trace.subagent.started", {
        sessionId,
        data: {
          toolUseId: entry.toolUseId,
          agentType: entry.toolName,
          description,
          prompt,
          model: "",
          ...traceIdentity(entry),
        },
      })
      return
    }

    emitter?.("trace.tool.started", {
      sessionId,
      data: {
        toolUseId: entry.toolUseId,
        toolName: entry.toolName,
        toolInput: traceInput(entry),
        ...traceIdentity(entry),
      },
    })
  }

  function emitTraceCompleted(entry: ToolExecutionEntry): void {
    const output = traceOutput(entry)
    if (entry.traceKind === "subagent") {
      emitter?.("trace.subagent.completed", {
        sessionId,
        data: {
          toolUseId: entry.toolUseId,
          result: output,
          isError: entry.status === "failed",
          ...traceIdentity(entry),
        },
      })
    } else {
      emitter?.("trace.tool.completed", {
        sessionId,
        data: {
          toolUseId: entry.toolUseId,
          toolOutput: output,
          isError: entry.status === "failed" || entry.status === "validation_failed",
          ...traceIdentity(entry),
        },
      })
    }
  }

  function dispose(): void {
    disposed = true
  }

  return { applyStoredFact, loadTimeline, dispose }
}

/** Runner start is a hard boundary: no tool call from a previous process can
 *  still be running. Record an interrupted result only when the projection has
 *  no terminal evidence. */
export async function repairInterruptedToolExecutions(
  store: SessionToolExecutionStore,
  writer: Pick<SessionFactWriter, "record" | "transaction">,
  protectedToolUseIds: ReadonlySet<string> = new Set(),
): Promise<void> {
  const facts = (await store.loadTimeline("unfinished")).flatMap((entry): SessionRuntimeFact[] => {
    if (entry.resultEventId || entry.validationEventId) return []
    if (protectedToolUseIds.has(entry.toolUseId)) return []
    return [{
      type: "tool.result.recorded",
      version: 3,
      actor: "flywheel",
      payload: {
        toolUseId: entry.toolUseId,
        outcome: "interrupted",
        contentPreview: "Interrupted: the session restarted before this tool call completed.",
        ...(entry.modelRequestId ? { modelRequestId: entry.modelRequestId } : {}),
        ...(entry.parentToolUseId ? { parentToolUseId: entry.parentToolUseId } : {}),
      },
    }]
  })
  if (facts.length === 0) return
  await writer.transaction(() => {
    for (const fact of facts) void writer.record(fact)
  })
  await store.loadTimeline("unfinished")
}

function traceIdentity(entry: ToolExecutionEntry) {
  return {
    executionMode: entry.executionMode,
    traceKind: entry.traceKind,
    ...(entry.modelRequestId ? { modelRequestId: entry.modelRequestId } : {}),
    ...(entry.parentToolUseId ? { parentToolUseId: entry.parentToolUseId } : {}),
  }
}

function traceInput(entry: ToolExecutionEntry): string {
  return entry.input === undefined
    ? entry.inputPreview ?? "{}"
    : truncateField(entry.input, MAX_FIELD_BYTES)
}

function traceOutput(entry: ToolExecutionEntry): string {
  return entry.contentPreview ?? ""
}

