import { Log } from "../../../diagnostics/log.js";
import type { AnyBlock, StreamPhase, ToolStreamingText, UserMessageBlock, WatchCommandSeed } from "../../events/output-blocks.js";
import type { OutputChangeBatch } from "../output-block-delta.js";
import type { BackgroundCommandRecord } from "../../runtime-facts/runtime-fact-types.js";
import { projectShellFor } from "../../person-shell.js";
import { personShellFields, personShellRow, personShellTiming } from "./structured-output-state.js";
import type { OutputProjectionEvent, SettledAssistantContent } from "../output-projection-events.js";
import { OutputToolProjector } from "./output-tool-projector.js";
import { StructuredOutputBuilder } from "./structured-output-builder.js";
import { assertNever } from "../../../guards/assert-never.js";
import { interruptedLabel } from "../run-labels.js";

const log = Log.create({ service: "output-projector" });

interface StreamingToolTextEntries {
  readonly [toolUseId: string]: ToolStreamingText;
}

interface LogMetadata {
  [key: string]: unknown;
}

interface OutputProjectionSnapshot {
  outputBlocks: readonly AnyBlock[];
  visibleMessageCountSuffix: number;
  streamPhase: StreamPhase | null;
  streamingOutputChars: number;
  streamingToolText: StreamingToolTextEntries;
}

interface OutputProjectorOptions {
  onChange?: () => void;
  /** The session id that log metadata names, read at each record; its owner
   *  can change it, as a completed turn reports the provider's session id. */
  sessionId?: () => string | undefined;
  /** Directory relative tool paths, file links, and diffs resolve against
   *  (ARCH-DIRECTORIES-007). The owning session's recorded execution directory; never the
   *  reader's own process directory. */
  /** The directory of new calls; a function for a chat that can move (ARCH-DIRECTORIES-027). */
  executionCwd: string | (() => string);
}

export class OutputProjector {
  private readonly builder: StructuredOutputBuilder;
  private readonly tools: OutputToolProjector;
  private readonly sessionId: () => string | undefined;

  constructor(options: OutputProjectorOptions) {
    // Forward directly: the builder's change latch only arms while a listener
    // exists, so wrapping the handler in an always-present closure would make
    // notifications without a listener latch it with nobody to re-arm.
    this.builder = new StructuredOutputBuilder({ onChange: options.onChange });
    this.sessionId = options.sessionId ?? (() => undefined);
    this.tools = new OutputToolProjector(this.builder, { executionCwd: options.executionCwd, sessionId: this.sessionId });
  }

  /** Stops change notification; the projector's listener never hears it again. */
  dispose(): void {
    this.builder.dispose();
  }

  get streamPhase(): StreamPhase | null {
    return this.builder.streamPhase;
  }

  /** The live turn's newest step, never a row from the display seed. */
  get liveStep() {
    return this.builder.liveStep;
  }

  snapshot(): OutputProjectionSnapshot {
    return {
      outputBlocks: this.getBlocks(),
      visibleMessageCountSuffix: this.builder.visibleMessageCountSuffix,
      streamPhase: this.streamPhase,
      streamingOutputChars: this.builder.streamingOutputChars,
      streamingToolText: this.builder.streamingToolText,
    };
  }

  /** Applies one projection event as one change: the change listener hears
   *  it after every step of the event, never between two of them. */
  apply(event: OutputProjectionEvent): void {
    this.builder.asOneChange(() => { this.applySteps(event); });
  }

  /** Insert a project command at launch or patch its existing row at settlement. */
  recordPersonShell(record: BackgroundCommandRecord, projectRoot: string): void {
    const id = record.toolUseId;
    const prior = this.builder.commandBlock(id);
    const timing = personShellTiming(record);
    if (prior?.personShell) {
      this.builder.patchCommand(id, personShellFields(prior.personShell.shell, timing));
    } else if (record.state === "running" || (record.status === "failed" && record.exitCode === undefined)) {
      // A failed spawn has an anchor and a failure record but never ran.
      this.builder.pushStandaloneToolEntry(personShellRow(id, record.description, timing, projectShellFor(process.platform), projectRoot));
    }
  }

  private applySteps(event: OutputProjectionEvent): void {
    switch (event.type) {
      case "push-text":
        this.builder.setStreamPhase("generating", event.timestamp);
        this.builder.pushText(event.text, event.timestamp, event.blockKey);
        return;
      case "push-thinking":
        if (event.parentToolUseId) return;
        this.builder.setStreamPhase("thinking", event.timestamp);
        this.pushThinkingContent(event);
        return;
      case "replace-text":
        this.builder.replaceText(event.blockKey, event.text);
        return;
      case "replace-thinking":
        this.builder.replaceThinking(event.blockKey, event.text);
        return;
      case "settle-assistant-message":
        for (const content of event.content) this.applySettledContent(content);
        this.builder.completeThinking(event.timestamp);
        return;
      case "complete-thinking":
        this.builder.completeThinking(event.timestamp);
        return;
      case "complete-text":
        if (this.builder.streamPhase === "generating") {
          this.builder.setStreamPhase(null, event.timestamp);
        }
        return;
      case "begin-turn":
        this.builder.resetPhase();
        return;
      case "set-model-phase":
        this.builder.setStreamPhase(event.phase, event.timestamp);
        return;
      case "push-user-message":
        this.builder.pushUserMessage(event.text, event.timestamp, event.pending ?? false, event.injected ?? false, event.submissionIds, event.images, event.from, event.dispatchIds, event.entryId);
        return;
      case "push-system-message":
        this.builder.pushSystemMessage(event.message, event.timestamp, { id: event.id, level: event.level, mutationEvidence: event.mutationEvidence, watch: event.watch });
        return;
      case "push-divider":
        this.builder.pushDivider(event.label, event.timestamp, event.id);
        return;
      case "tool-use":
        if (!event.parentToolUseId) this.builder.setStreamPhase("generating", event.timestamp);
        this.tools.handleToolUse(event);
        return;
      case "tool-input-delta":
        if (!event.parentToolUseId) this.builder.addStreamingChars(event.partialJson.length);
        this.tools.handleToolInputDelta(event.toolUseId, event.partialJson);
        return;
      case "tool-preview-check":
        this.tools.handleToolPreviewCheck(event.toolUseId, event.operation);
        return;
      case "abandon-tool-inputs":
        if (event.parentToolUseId) return;
        this.tools.abandonToolInputs();
        return;
      case "tool-execution-output":
        if (event.parentToolUseId && !this.isWatchChild(event.toolUseId)) return;
        this.tools.handleToolExecutionOutput(event.toolUseId, event.output);
        return;
      case "tool-execution-output-recorded":
        if (!event.parentToolUseId || this.isWatchChild(event.toolUseId)) this.tools.handleToolExecutionOutputRecorded(event.toolUseId, event);
        return;
      case "watch-command":
        this.builder.recordWatch(event.record);
        return;
      case "tool-work-ended":
        this.tools.handleToolWorkEnded(event.toolUseId, event.endedAt);
        return;
      case "tool-input-complete":
        if (!event.parentToolUseId) this.builder.setStreamPhase("tool_executing", event.timestamp);
        this.tools.handleToolInputComplete(event.toolUseId, event.name, event.input, event.timestamp, event.parentToolUseId, event.nestedInCode, event.leadingTextId);
        return;
      case "tool-result":
        this.handleToolResult(event);
        return;
      case "tool-result-ack":
        if (event.parentToolUseId) return;
        this.tools.ackToolResult(event.toolUseId);
        return;
      case "push-question":
        this.builder.setStreamPhase("tool_executing", event.timestamp);
        this.builder.pushQuestion(event.toolUseId, event.questions, event.timestamp);
        return;
      case "answer-question":
        this.builder.answerQuestion(event.toolUseId, { answers: event.answers, chosen: event.chosen });
        return;
      case "cancel-question":
        this.builder.cancelQuestion(event.toolUseId);
        return;
      case "agent-dispatched": {
        if (this.tools.dispatchChild(event.toolUseId)) return;
        const dispatchedAgentId = this.findParentAgentId(event.toolUseId, "agent-dispatched");
        if (dispatchedAgentId) this.builder.dispatchAgent(dispatchedAgentId);
        return;
      }
      case "agent-queued": {
        const queuedAgentId = this.findParentAgentId(event.toolUseId, "agent-queued");
        if (queuedAgentId) this.builder.queueAgent(queuedAgentId);
        return;
      }
      case "agent-paused": {
        if (this.tools.pauseChild(event.toolUseId, interruptedLabel(event.pausedBy))) return;
        const pausedAgentId = this.findParentAgentId(event.toolUseId, "agent-paused");
        if (pausedAgentId) this.builder.pauseAgent(pausedAgentId, event.pausedBy);
        return;
      }
      case "set-subagent-model": {
        const agentId = this.findParentAgentId(event.toolUseId, "set-subagent-model", { model: event.model });
        if (agentId) this.builder.setAgentModel(agentId, event.model);
        return;
      }
      case "set-agent-link": {
        this.tools.setChildLink(event.toolUseId, event.linkUri);
        return;
      }
      case "retract-draft":
        this.retractDraft(event);
        return;
      case "end-turn":
        this.endTurn(event.timestamp, event.finalStatus);
        return;
      default:
        assertNever(event);
    }
  }

  /** A Code child has its own tool row. A subagent's calls do not. */
  private isWatchChild(id: string): boolean {
    const block = this.builder.commandBlock(id);
    return block?.runCategoryOverride === "execute" && block.watchCommand !== undefined;
  }

  private handleToolResult(event: Extract<OutputProjectionEvent, { type: "tool-result" }>): void {
    this.tools.resolveToolResult(event.toolUseId, event.outcome, event.content, event.source ?? "render", event.details, event.executionOutputTail);
    // Exit condition: last in-flight top-level tool resolved. The model is now
    // processing tool results but hasn't emitted a delta yet; UI should
    // read "Idle", not stale "Executing". Only override when phase
    // is still tool_executing; if something else moved it, trust that.
    // Nested (subagent) tool results never touch phase; that's owned by
    // the parent agent's own events.
    if (!event.parentToolUseId && !this.tools.hasActiveTools && this.builder.streamPhase === "tool_executing") {
      this.builder.setStreamPhase(null, event.timestamp);
    }
  }

  /** The content half of each step's live handling, with no phase write. */
  private applySettledContent(content: SettledAssistantContent): void {
    switch (content.type) {
      case "push-text":
        this.builder.pushText(content.text, content.timestamp, content.blockKey);
        return;
      case "replace-text":
        this.builder.replaceText(content.blockKey, content.text);
        return;
      case "push-thinking":
        this.pushThinkingContent(content);
        return;
      case "replace-thinking":
        this.builder.replaceThinking(content.blockKey, content.text);
        return;
      case "retract-draft":
        this.retractDraft(content);
        return;
      case "tool-use":
        this.tools.handleToolUse(content);
        return;
      default:
        assertNever(content);
    }
  }

  private pushThinkingContent(event: Extract<OutputProjectionEvent, { type: "push-thinking" }>): void {
    // Char accounting lives here, not in the builder, so every top-level
    // route counts: visible/hidden foreground thinking blocks and
    // redacted thinking that arrives as a token estimate with no text.
    const chars = event.text.length + (event.estimatedTokens ?? 0) * 4;
    if (chars > 0) this.builder.addStreamingChars(chars);
    this.builder.pushThinking(event.text, event.timestamp, event.blockKey);
  }

  private retractDraft(event: Extract<OutputProjectionEvent, { type: "retract-draft" }>): void {
    this.builder.retractDrafts(event.kind, event.blockKeys);
    if (event.retractedChars !== undefined) this.builder.addStreamingChars(-event.retractedChars);
  }

  private findParentAgentId(toolUseId: string, operation: string, meta: LogMetadata = {}): string | undefined {
    const agentId = this.tools.parentAgentId(toolUseId);
    if (!agentId) {
      log.warn(`${operation}: parentAgentId not found`, {
        sessionId: this.sessionId(),
        toolUseId,
        ...meta,
        trackedToolCount: this.tools.trackedToolCount,
      });
    }
    return agentId;
  }

  getBlocks(): readonly AnyBlock[] {
    return this.builder.getBlocks();
  }

  /** The text that row `blockKey` of `kind` holds: the one copy of a
   *  streamed draft. */
  contentOf(kind: "text" | "thinking", blockKey: string): string | undefined {
    return this.builder.contentOf(kind, blockKey);
  }

  drainChanges(): OutputChangeBatch {
    return this.builder.drainChanges();
  }

  /** Seeds the session's output window; its first block sits at absolute
   *  index `sequenceStart`, and every change is minted from there. */
  seedBlocks(prior: readonly AnyBlock[], sequenceStart: number, watchCommands?: WatchCommandSeed): void {
    this.builder.seedBlocks(prior, sequenceStart, watchCommands);
    this.tools.seedAgentBlocks(prior);
  }

  hasQueued(): boolean {
    return this.builder.hasQueued();
  }

  drainQueued(identity?: Pick<UserMessageBlock, "submissionIds" | "dispatchIds">): string[] {
    return this.builder.drainQueued(identity);
  }

  withdrawQueued(dispatchIds: readonly string[]): (() => void) | null {
    return this.builder.withdrawQueued(dispatchIds);
  }

  resetTracking(): void {
    this.tools.reset();
    this.builder.resetTracking();
  }

  private endTurn(timestamp: number, finalStatus: "completed" | "paused" | "teardown"): void {
    this.builder.completeThinking(timestamp);
    this.tools.finalizeActiveTopLevelTools(finalStatus === "completed" ? "completed" : "paused");
    if (finalStatus === "completed") this.builder.closePendingAgentBlocks(timestamp);
    else if (finalStatus === "paused") this.builder.interruptPendingAgentBlocks(timestamp);
    else this.builder.interruptOpenAgentBlocks(timestamp);
    // A quiet background command sends its tail only once. Settlement,
    // not the end of the launching turn, replaces it with recorded output.
    for (const id of Object.keys(this.builder.streamingToolText)) {
      const command = this.builder.commandBlock(id);
      if (command?.watchCommand ? command.watchCommand.outcome === undefined : command?.background && command.endedAt === undefined) continue;
      this.builder.clearToolTextSilently(id);
    }
    this.builder.resetPhase();
  }
}
