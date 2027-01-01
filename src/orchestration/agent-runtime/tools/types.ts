import type { RepositoryObserver } from "../../module-contract/module-seams.js"
import type { Redacted } from "effect";
import type { CapabilityAdmission, CapabilityGrant, CapabilityRequest, ModulePolicy } from "../../config/policy/module-policy.js";
import type { ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js";
import type { LauncherScope } from "../../../infra/process-supervisor.js";
import type { ToolAction } from "../../../infra/definitions/workflow/workflow-types.js";
import type { SessionFactWriter } from "../../session/persistence/session-fact-writer.js";
import type { ToolOutcome } from "../../../infra/substrate/runtime-facts/tool-outcome.js";
import type { ToolStateChanges, ToolStateSnapshot } from "../../../infra/substrate/session-content-schema.js";
import type { BackgroundWorkRegistry } from "../../session/control/background-work/background-work.js";
import type { BackgroundWorkResult, ToolCallIdentity } from "../../session/control/background-work/background-work-types.js";
import type { CommandEnd, CrossingWork, SavedWorkRow } from "../../session/control/saved-work.js";
import type { RunningScript } from "./bash/execution/running-work-check.js";
import type { LlmToolOutputPart } from "../../../infra/providers/llm/tool-output-part-schema.js";
import type { ToolCall, ToolWirePresentation } from "../llm/types.js";
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js";
import type { ExecutionEnvironment } from "./environment/execution-environment.js";
import type { FileReadLedger } from "./files/file-read-ledger.js";
import type { ContextAdmission } from "../compaction/compaction-policy.js";
import type { GitAiAttributionService, GitAiCredit } from "../git-ai-attribution-service.js";
import type { NestedToolDispatchBatch } from "./dispatch/nested-tool-dispatch.js";
import type { ReadCommandEvidence, ReadToolResults } from "../../../workflows/output-contract/evidence.js";
import type { HandoffRejection } from "./sessions/handoff-tool-schema.js";

import type { PersistentProcessClient } from "../../../infra/supervision/persistent/persistent-process-manager.js";
import type { BridgedPersistentProcessClient } from "../../../infra/supervision/persistent/persistent-process-bridge.js";
import type { ModuleRuntimes } from "../../../infra/definitions/modules/module-runtime.js";
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import type { CommittedTree } from "../../session/conversation/conversation-projection.js";
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js";
import { canonicalModuleIds, MODULE_IDS, type ModuleId } from "../../../protocol/runtime/module-ids.js";
import type { RuntimeToolExecution } from "../../../infra/substrate/output/tools/types.js";

/** Closed tool authority for an execution. Absence retains ordinary selection. */
export type ToolProfile = "none";

/** Whom the file changes of one provider request are credited to, and the service that reports them. Captured when
 *  the request starts, and only while Git AI attribution is on. */
export interface ToolAttributionIdentity extends GitAiCredit {
  readonly service: GitAiAttributionService;
}

export interface RuntimeToolInput {
  [field: string]: unknown;
}



/** What the model reads when a call needs an optional capability the selection
 *  does not hold. One wording for every refusal of a disabled tool, wherever the
 *  refusal is decided. */
export function refuseDisabledToolCall(name: string, reason: string): string {
  return `${reason}. Do not call ${name} again in this session; continue without it.`;
}

const applyCapabilityGrant = Symbol("CapabilityAccess.applyGrant");
/** The capability boundary one model tool call passes (ARCH-RUNTIME-068). A tool call is
 *  either the bounded continuation of an operation that already holds a grant
 *  authorizing it, or a new optional operation that admits against current
 *  policy. A stale call the model kept from an earlier request is refused here. */
export interface CapabilityAccess {
  /** Grant of the admitted operation this call belongs to, when there is one. */
  readonly grant?: CapabilityGrant;
  /** Set when no person reads the work this boundary admits: an unattended chat's boundary, which every agent that the
   *  chat starts inherits. A method that a person answers or approves is then no capability of any agent of the tree
   *  (PI-AGENT-121). */
  readonly unattended?: true;
  /** The only modules this boundary admits, when it admits fewer than every module. */
  readonly ceiling?: readonly ModuleId[];
  /** Whether this context holds one capability right now. */
  available(capability: ModuleId): boolean;
  admit(request: CapabilityRequest): Promise<CapabilityAdmission>;
  /** Factory-owned operation. Structural implementations cannot mint wider access. */
  readonly [applyCapabilityGrant]?: (grant: CapabilityGrant) => CapabilityAccess;
}

/** The boundary a context that owns no capability policy holds: no optional
 * capability, and every admission refused. Absence of a policy is not
 * permission, so a realm wired without one runs core tools only. */
export const NO_CAPABILITY_ACCESS: CapabilityAccess = Object.freeze({
  available: () => false,
  admit: async (request: CapabilityRequest): Promise<CapabilityAdmission> => ({
    ok: false,
    missing: canonicalModuleIds(request.required),
    reason: `${request.operation} is unavailable: this context holds no capability policy`,
  }),
});


/** The capability boundary of work this policy admits. Every producer of a
 *  `CapabilityAccess` builds it here, so `available` and `admit` always read the
 *  same authority, and a grant applied later keeps the ceiling and `unattended`. */
export function capabilityAccessFor(
  capabilities: Pick<ModulePolicy, "admit" | "state">,
  grant?: CapabilityGrant,
  ceiling: readonly ModuleId[] = MODULE_IDS,
  unattended = false,
): CapabilityAccess {
  const boundedCeiling = canonicalModuleIds(ceiling);
  const createAccess = (activeGrant?: CapabilityGrant): CapabilityAccess => ({
    ...(activeGrant ? { grant: activeGrant } : {}),
    ...(unattended ? { unattended: true as const } : {}),
    ...(boundedCeiling.length < MODULE_IDS.length ? { ceiling: boundedCeiling } : {}),
    available: (capability) => boundedCeiling.includes(capability)
      && (grantCovers(activeGrant, [capability]) || capabilities.state().capabilities.includes(capability)),
    admit: async (request) => {
      const outsideCeiling = canonicalModuleIds(request.required).filter((capability) => !boundedCeiling.includes(capability));
      if (outsideCeiling.length > 0) {
        return { ok: false, missing: outsideCeiling, reason: `${request.operation} is unavailable: ${outsideCeiling.join(", ")} exceeds this host's capability ceiling` };
      }
      return await capabilities.admit(request);
    },
    [applyCapabilityGrant]: createAccess,
  });
  return createAccess(grant);
}

/** Applies a grant only through the opaque operation owned by the access factory. */
export function withCapabilityGrant(access: CapabilityAccess, grant: CapabilityGrant): CapabilityAccess {
  return access[applyCapabilityGrant]?.(grant) ?? access;
}

/** Whether a grant already authorizes this requirement, so the operation
 *  continues on it instead of admitting again. Only the requirement set the
 *  grant was admitted for is authorized: the selection it carries is evidence of
 *  the configuration that satisfied it, not a licence for unrelated work. */
export function grantCovers(grant: CapabilityGrant | undefined, required: readonly ModuleId[]): boolean {
  return grant !== undefined && required.every((capability) => grant.required.includes(capability));
}

const DEFAULT_EXECUTION: RuntimeToolExecution = {
  mode: "foreground",
  traceKind: "tool",
};

export function runtimeToolExecution(tool: RuntimeTool | undefined): RuntimeToolExecution {
  return tool?.execution ?? DEFAULT_EXECUTION;
}

/** Identity pair of `context`'s originating tool call, for deferred facts
 *  (live output tails, background meta) that echo the input fact's identity. */
export function toolCallIdentity(context: ToolContext): ToolCallIdentity {
  return {
    ...(context.parentToolUseId ? { parentToolUseId: context.parentToolUseId } : {}),
    ...(context.modelRequestId ? { modelRequestId: context.modelRequestId } : {}),
  };
}

/**
 * Runtime contract for a tool: input schema, prompt fields, execution
 * semantics, and execute handler. Display metadata lives in
 * `infra/tools/displays/<name>.ts`; it must not decide scheduling or trace
 * classification.
 */

/** How a script receives a call's result. Absent: the `{ outcome, content }` envelope of a code-only tool. `text`:
 *  the call resolves to `content` as a string. `json`: it resolves to `content` parsed as JSON. `reject`: the call
 *  rejects with `content` as the error text. `withhold`: a planned replacement moved the call's command while it ran,
 *  so the script gets no answer and takes no further step (ARCH-TOOLS-074). */
type ScriptResolution = "text" | "json" | "reject" | "withhold";

export interface BoundedStringCodeModeOutput {
  readonly kind: "bounded-string";
  encode(result: ToolResult): { readonly outcome: ToolOutcome; readonly content: string; readonly script?: ScriptResolution };
}

/** Code-mode transport keeps text script-visible. The adapter relays image parts on the outer result. */
export const boundedStringCodeModeOutput: BoundedStringCodeModeOutput = Object.freeze({
  kind: "bounded-string",
  encode: (result: ToolResult) => ({
    outcome: result.outcome,
    content: typeof result.content === "string"
      ? result.content
      : result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
  }),
});

/** The transport of a direct tool without its own: a call resolves to the result's `scriptValue`, else to the text
 *  the model would read, recovery notice included, and rejects with that text when the call did not succeed. A result
 *  that is only data has no text to give. */
export const directCodeModeOutput: BoundedStringCodeModeOutput = Object.freeze({
  kind: "bounded-string",
  encode: (result: ToolResult) => {
    const { outcome, content } = boundedStringCodeModeOutput.encode(result);
    if (outcome !== "ok") return { outcome, content, script: "reject" as const };
    if (result.data && result.scriptValue === undefined) return { outcome, content: "", script: "text" as const };
    return result.scriptValue === undefined
      ? { outcome, content, script: "text" as const }
      : { outcome, content: JSON.stringify(result.scriptValue), script: "json" as const };
  },
});

/** Synonyms of argument keys, by the declared key. */
export type KeySynonyms = ReadonlyMap<string, readonly string[]>;

export interface RuntimeTool {
  name: string;
  action: ToolAction;
  description: string;
  promptGuidelines?: readonly string[];
  /** Guidelines resolved while each request assembles its system prompt. */
  livePromptGuidelines?: () => readonly string[];
  /** A catalog of `- id: text` lines under one heading line, which the system prompt renders as a part of its own.
   *  A conversation whose prompt is fixed learns of a later change as the changed lines only (ARCH-CONTEXT-044). */
  promptCatalog?: string;
  /** The catalog lines, by id, that belong to another section of the built-in instructions than the catalog's own:
   *  a line leaves the prompt while the person has its section off, and the tool still serves its entry. */
  promptCatalogSections?: { readonly [id: string]: string };
  promptExamples?: string;
  /** Provider-facing JSON schema. The root is always one `type: "object"`
   *  schema: providers reject a union root (`oneOf`, `anyOf`, `allOf`), so
   *  variants are one flat object with a discriminating enum field and the
   *  handler enforces per-variant requirements. */
  inputSchema: RuntimeToolInput;
  /** Optional schema for dispatch coercion and validation before execution gates.
   *  Use when executable inputs include fields omitted from the provider-facing schema. */
  inputValidationSchema?: RuntimeToolInput;
  /** Synonyms of the tool's top-level argument keys that mean the declared key only in this tool, such as a time
   *  unit, by the declared key. Dispatch coercion reads them as it reads the shared synonyms (ARCH-TOOLS-069). */
  inputKeySynonyms?: KeySynonyms;
  /** Reference material that belongs to the tool's contract when the tree offers the tool in short form, such as the
   *  dispatch tool's persona catalog (ARCH-CONTEXT-039). A full-form tool renders it elsewhere. */
  contractReference?: () => string;
  /** Set when the tree offers the tool in short form (`short-form.ts`). It stays on a refused short-form tool. */
  shortForm?: true;
  /** The full contract that a call with no arguments returns, and an invalid call returns after its problems
   *  (ARCH-TOOLS-058). Present only on a short-form tool that the agent may call. */
  contract?: () => string;
  /** Provider wire presentation when the tool is more than a JSON function, such as a grammar-constrained custom tool. */
  wire?: ToolWirePresentation;
  /** `exclusive`: a module's code-only tool, such as an external tool server's, which only scripts call. Absent: a
   *  direct tool, which scripts also call unless `directOnly` says why they cannot. */
  codeMode?: "exclusive";
  /** The name of the `CodeNamespace` that a code-only tool belongs to. A dotted tool name does not tell it, because a
   *  namespace name can hold a dot. */
  codeNamespace?: string;
  /** For a code-only tool: what its source bound the name to, without a secret, so that a script which a later build
   *  continues never reaches another source under the same name. Without it such a script cannot call the tool any more
   *  (ARCH-TOOLS-091). */
  binding?: string;
  /** Why a script cannot call the tool, or the one action that this input asks for, as a full sentence that the
   *  script reads in its refusal (ARCH-TOOLS-064). A tool states it when a call ends, parks, or moves the turn, must
   *  be alone in its message, settles or reports to its own call in the conversation, can outlast a script, or returns
   *  text that must arrive whole. */
  directOnly?: string | ((input: Readonly<RuntimeToolInput>) => string | undefined);
  /** What a script's call of a direct tool resolves to, when that is more than its text: the TypeScript type, and a
   *  note that a script writer needs. The catalog signature and the direct tool text both read it. */
  scriptResult?: { readonly type: string; readonly note?: string };
  /** The transport to a script when it is not the default of a direct tool (`directCodeModeOutput`). */
  codeModeOutput?: BoundedStringCodeModeOutput;
  /** Outer tools can bypass child admission because they own a nested batch. */
  gateAdmission?: "none";
  execution?: RuntimeToolExecution;
  /** Start only after the assistant tool-use message is durably acknowledged. */
  deferUntilAssistantCommitted?: true;
  /** Whether the normalized input can share the concurrency gate. Dynamic
   *  predicates are evaluated immediately before gate acquisition. */
  isConcurrencySafe: boolean | ((input: Readonly<RuntimeToolInput>) => boolean);
  /** The tool's deterministic execution policy (ARCH-TOOLS-008). The
   *  dispatcher runs it on the validated, repaired input before concurrency,
   *  capability admission, and the module execution gate, so a refused call
   *  never reaches any of them. Returns the model-readable refusal, or
   *  undefined to admit; `execute` trusts that admission and repeats no check.
   *  Must not throw. */
  executionPolicy?: (input: Readonly<RuntimeToolInput>, context: ToolContext) => Promise<string | undefined>;
  /** One asynchronous preparation performed before path-gate admission and
   *  every execution gate. It may reserve the paths the input names, and it may
   *  repair the input: the repaired input replaces the model's for admission,
   *  gates, and execution alike, and `notice` leads the tool result so the model
   *  sees what changed. Input has shared conversions but is not yet structurally
   *  validated. Implementations must narrow each field before using it and must
   *  preserve fields they do not repair for final validation.
   *
   *  `reservedPaths` are the absolute mutation targets for path-scoped gate
   *  admission (ARCH-TOOLS-004): a not-safe call that declares its target
   *  paths may run alongside calls whose reserved paths do not overlap. A tool
   *  without a declarable target (bash) omits them and stays fully exclusive,
   *  as does an input that carries no usable path. The dispatcher alone
   *  canonicalizes them, with `ExecutionEnvironment.mutationPath` of the agent's
   *  environment, so the gates and the file-mutation queue there agree on what
   *  "same file" means. */
  prepareAdmission?: (input: Readonly<RuntimeToolInput>, context: ToolAdmissionContext, signal?: AbortSignal) => Promise<{
    readonly reservedPaths?: readonly string[];
    readonly repair?: { readonly input: RuntimeToolInput; readonly notice: string };
  }>;
  /** Exempts this tool's results from the runtime's 30KB tool-result byte
   *  cap. Reserve for tools whose output is author-bounded definition text
   *  (e.g. briefs), where head+tail truncation would corrupt the
   *  content rather than trim noise. Unbounded-output tools stay capped. */
  uncappedOutput?: boolean;
  /** The tool bounds its own result text and sets `fullContent` when it cuts it, such as the code tool's output
   *  budget, so the per-result byte cap does not cut it a second time. Unlike `uncappedOutput`, the result stays
   *  under the turn's aggregate tool-output budget. */
  boundsOwnOutput?: true;
  /** Tool owns its full model-visible input-validation conversation; the
   *  dispatcher skips central structural validation. Handoff needs this
   *  because collapsed-payload recovery must run before any schema check
   *  rejects the malformed shape. */
  validatesOwnInput?: true;
  /** Exempts this tool from the dispatcher's generic inactivity watchdog
   *  (`tool-dispatch.ts`). Reserve for tools with their own bounded timeout
   *  (bash escalates its own kill timer) or that legitimately block on
   *  something outside the process for longer than any tool call should
   *  otherwise take (ask_user waits on a human). Every other tool is
   *  presumed to complete quickly, so a hang is presumed a bug. */
  unboundedDuration?: true;
  /** Continues work that a planned replacement saved from a call of this tool (ARCH-TOOLS-090). Present only on the tool
   *  of an agent that may call it. */
  savedWork?: SavedWorkTool;
  execute: (input: RuntimeToolInput, context: DispatchedToolContext) => Promise<ToolResult>;
}

interface SavedWorkTool {
  /** The module that owns the work (`CrossingWork.module`). */
  readonly module: string;
  /** Settles once the sources of the tools that such work can call have started. */
  readonly ready: () => Promise<void>;
  /** Continues the work under the id of its call, with `context` of that call. It reads the work's file, claims the work,
   *  and starts it in the step that got the claim. It gives the reason when this build cannot continue the work, and
   *  nothing when the claim failed or `signal` aborted first. */
  readonly continue: (work: SavedWork, context: DispatchedToolContext) => Promise<ContinuedWork | { readonly refused: string } | undefined>;
}

/** Work that an earlier build saved. */
export interface SavedWork extends Pick<SavedWorkRow, "processId" | "toolUseId" | "startedAtMs" | "payload"> {
  /** The private file of the work. */
  readonly path: string;
  /** Aborts when the work is stopped or handed on before it was claimed. */
  readonly signal: AbortSignal;
  /** Claims the work. False when another consumer did. */
  readonly claim: () => Promise<boolean>;
  /** The end of a command that the work waits for. */
  readonly commandEnd: (processId: string) => Promise<CommandEnd>;
  /** The work took the end of the command, so no later build gives it again. */
  readonly commandTaken: (processId: string) => void;
  /** Stops a command that the work waited for and needs no more. Nobody hears of its end. */
  readonly stopCommand: (processId: string) => void;
}

/** Work that continues, as background work of its session. */
export interface ContinuedWork {
  /** How the work began: it goes on, it ended before that as work of this build does, or this build cannot continue it. Until
   *  then it took up no call, and with a refusal `done` never settles. It never settles for work that is saved again first. */
  readonly begun: Promise<"goes on" | "ended" | { readonly refused: string }>;
  readonly done: Promise<BackgroundWorkResult>;
  readonly stop: (message: string) => void;
  readonly script: RunningScript;
  readonly crossing: CrossingWork;
}

/** What a tool shows the model without the authority that runs it. A
 *  definition of this shape names no per-agent surface, so every agent of a
 *  chat tree advertises the same bytes for the tool whether it can run it. */
export type AdvertisedTool = Omit<RuntimeTool, "execute">;

/** A retained file that holds a tool's full payload, and the byte size and
 *  sha256 of that file's content. */
export interface RetainedFullContent {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** What crosses between a script and its nested call beside the recorded input or result (ARCH-TOOLS-085). It lives in
 *  memory only: no fact, log, or model text holds it, so the call's input and result state its size and hash. */
export interface CallData {
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** The names and values of HTTP headers, whose values are secrets by default. */
  readonly headers?: Redacted.Redacted<readonly (readonly [name: string, value: string])[]>;
}

/** Why a script needs no more of a reply that it reads in parts: it left the rest unread, its own signal aborted the call,
 *  or it held too much data. */
export type ReplyCancel = "unread" | "aborted" | "too-large";

/** Lets a call answer its script before the call ends (ARCH-TOOLS-087). */
export interface ReplyStream {
  /** Aborts with a `ReplyCancel` as its reason. */
  readonly canceled: AbortSignal;
  /** Gives the script `head` as the result of the call. The script then asks `next` for one part after the other: a
   *  success with data is a part, one without data is the end, and a failure rejects the read. What the call returns
   *  later is only its record, so it returns before or as `next` gives the end or a failure. The call holds no permit of
   *  the concurrency gate from here on (ARCH-TOOLS-004). */
  readonly open: (head: ToolResult, next: () => Promise<ToolResult>) => void;
}

/** The memory that a script and one of its nested calls share while the call runs. */
export interface CallExchange {
  /** What the script sent beside the input. */
  readonly data?: CallData;
  /** Holds room for a reply of `bytes` in place of the room that the call held before, until the script took the reply
   *  or the call failed. A call asks before it allocates a reply that can be large. Gives the refusal when the script's
   *  replies leave no such room. */
  readonly reserveReply?: (bytes: number) => string | undefined;
  readonly stream?: ReplyStream;
}

/** The most bytes that one call takes or gives beside its record. */
export const MAX_CALL_DATA_BYTES = 50 * 1024 * 1024;

interface ReservedToolState {
  readonly owner: string;
  readonly changes: ToolStateChanges;
}

/** One tool's private values within a single result batch. */
export interface ToolStateBatch {
  /** The branch's values with every change that this batch reserved so far. */
  values(): ToolStateSnapshot;
  /** Applies a change and returns the one that the result stores. It states the final value, or the delete, of every
   *  key that the batch changed so far, so it holds also when an earlier result of the batch is not accepted. */
  reserve(changes: ToolStateChanges): ReservedToolState;
}

export interface ToolResult {
  // Convenience union; normalized to LlmToolOutputPart[] once at the producer boundary in agent-loop-tools.collectResults.
  content: string | LlmToolOutputPart[];
  outcome: ToolOutcome;
  /** Pre-drop payload for tools that emit a lossy view (search match-limit,
   *  bash compression, etc). When set, the agent-loop middleware saves this
   *  to the session breadcrumb dir and appends a single recovery notice to
   *  `content`. Tools must not write breadcrumbs themselves. */
  fullContent?: string;
  /** A file the tool already retained that holds the full payload, with
   *  its measured size and digest, for a lossy view whose payload is not in
   *  memory. The middleware names this file in its one recovery notice and
   *  writes no breadcrumb. Tools still never write breadcrumbs or notices. */
  retainedFullContent?: RetainedFullContent;
  /** Sanitized bounded subprocess output captured only for durable UI replay. */
  executionOutputTail?: string;
  /** What a settled shell command's text holds for a script call that reads it as data, in memory only: the output
   *  before the exit line, and the report of a mutating command's landing. The notes that the model reads after
   *  them, such as a handoff citation or a recovery notice, are not part of it. */
  commandOutput?: { readonly output: string; readonly landingReport?: string };
  /** The data of a successful result for a script call, in memory only: it is never stored and never sent to the
   *  model, which reads `content`. It must survive `JSON.stringify`. */
  scriptValue?: object | string | number | boolean | null;
  /** For a script that made the call: the data that it gets beside `scriptValue`, or alone when that is absent. */
  data?: CallData;
  /** For a call of a function with `recordsWhenTaken`: runs in the step in which the script took the result, before any
   *  later call of the script. It does not run for a result that the script never got. */
  whenTaken?: () => void;
  /** For a script that made the call: the own fields of the error that a failed call rejects with, such as the `code`
   *  of a file error. */
  errorFields?: { readonly [field: string]: string | number };
  /** Tool signals the agent loop should exit cleanly after this batch.
   *  The loop honors handoff as final on success; other terminating
   *  tools still require batch unanimity. A pending injected input
   *  still wins; see agent-loop.ts. */
  terminate?: boolean;
  /** Structured display metadata for the output layer, such as the
   *  `{ mutationEvidence }` of a file change or read's `{ displayContent }`. */
  details?: unknown;
  /** For a script: the id of the nested call that made each image of `content`, in image order. Finalization keeps
   *  the ids of the images that it keeps under `details.imageCalls`, which transcript rows read. The conversation,
   *  and so every provider request, holds the images without them. */
  imageCalls?: readonly string[];
  /** The canonical directory that this call moves its chat to (ARCH-DIRECTORIES-027). The conversation records it
   *  with the result, and the calls of the next message run there. */
  executionDirectory?: string;
  /** Private change proposed by this call. Finalization asks once, and only
   *  for a result that may carry one: a successful result, or a failed one
   *  with `toolStateOutlivesError` (ARCH-TOOLS-078). */
  reserveToolState?: () => ReservedToolState;
  /** Keeps the private change when the result reports an error. An
   *  interrupted or blocked result never carries one. */
  toolStateOutlivesError?: true;
  /** Content inserted as one user message after this tool batch settles and before the next model request. */
  nextUserContent?: LlmToolOutputPart[];
  /** When true, the agent loop emits `tool_result_ack` instead of
   *  `tool_result` to the render stream. The conversation still receives
   *  the full tool result, but the render layer keeps the agent block
   *  active until the real `tool_result` arrives later. */
  deferCompletion?: boolean;
  /** Graceful shutdown suspended this tool at a durable continuation point.
   *  The dispatcher must settle its Promise without emitting or committing
   *  any result from the abandoned in-memory turn. */
  suspendTurn?: true;
}

export interface ShellCommand {
  readonly command: string;
  readonly cwd: string;
}

export interface ToolNameMap {
  logical(presented: string): string;
  presented(logical: string): string;
}

/** The part of a tool context known before a call is admitted. */
export type ToolAdmissionContext = Pick<ToolContext, "executionCwd" | "executionEnvironment" | "protectedTraversalRoots" | "scratchDir" | "readToolPath"> & Partial<Pick<ToolContext, "projectRoot" | "stateDir" | "userDataRoot">>;

/** Reads a path as a tool input spells it, relative to `root`, into the absolute path that it names. */
export type ToolPathReader = (root: string, rawPath: string) => Promise<string>;

/** The charter policy in force for one tool call: read from the session's
 *  experiment projection at dispatch time, never captured at assembly. */
export interface ExperimentGuardSnapshot {
  readonly active: boolean;
  readonly initialized: boolean;
  readonly workDir: string;
  readonly protectedPaths: readonly string[];
  readonly sealedPaths: readonly string[];
}

export interface ToolContext {
  /** Directory this tool call executes in: the session's recorded execution
   *  directory, or a subdirectory a caller named. */
  executionCwd: string;
  /** What the calling agent works in, for a tool that reads the agent's files or directories itself. Read it through
   *  `executionEnvironmentOf`: absent means the project's computer. */
  executionEnvironment?: ExecutionEnvironment;
  /** A temporary working folder that the execution environment supplies for one shell call. Preparation may refuse
   *  before launch. Settlement removes the folder and reports any failure to return the files. */
  commandFiles?: {
    stage(signal?: AbortSignal): Promise<void>;
    finish(success: boolean, signal?: AbortSignal): Promise<string | undefined>;
  };
  /** The path readings of this call, which its admission and its handler share (`toolPathOf`). The dispatch seam sets
   *  it for each call. Absent outside dispatch, where every use reads the path again. */
  readToolPath?: ToolPathReader;
  /** The only way a tool starts a process: the runtime generation's launcher,
   *  which admits the payload only after the guardian owns its container.
   *  Absent for tool contexts with no launch surface, where a tool that needs
   *  one fails closed rather than spawning something nobody owns. */
  spawnOwned?: LauncherScope["spawnOwned"];
  /** Host-owned launch authority for commands explicitly admitted to outlive Flywheel. */
  persistentProcesses?: PersistentProcessClient | BridgedPersistentProcessClient;
  /** Re-reads the effective host permission immediately before each persistent launch. */
  admitPersistentProcess?: () => boolean | Promise<boolean>;
  /** Canonical directory that owns the project's durable state. Every durable
   *  project write a tool makes - memory, the project skill store, learning
   *  audit and consent evidence - is scoped to this directory, never to
   *  `executionCwd`. */
  projectRoot: string;
  /** The directory that holds the state of the project. */
  stateDir: ProjectStateDir;
  /** Startup-owned account directory. Never derived from the shell's HOME. */
  userDataRoot: string;
  /** Canonical credential roots rejected only when directory traversal discovers them through a linked child. */
  protectedTraversalRoots?: readonly string[];
  /** The attribution of the request that made this call. Absent while Git AI attribution is off. */
  attributionIdentity?: ToolAttributionIdentity;
  signal?: AbortSignal;
  /** Run-scoped disposal signal. Unlike signal, this survives turn interrupt/ESC. */
  disposalSignal?: AbortSignal;
  /** Background-work signal: session-scoped when the runner's caller supplies
   *  one, otherwise the run disposal signal. Governs work that outlives the
   *  turn, such as a backgrounded command's log tailer. */
  backgroundSignal?: AbortSignal;
  /** The runtimes of this runner's enabled modules, read by execution gates
   *  through their typed handles. Absent, every gate sees no runtime. */
  moduleRuntimes?: ModuleRuntimes;
  repositoryObservers?: () => readonly RepositoryObserver[];
  /** Validated handoff capture and behavior. Present only when the handoff
   *  tool is available, so invalid partial configurations are unrepresentable. */
  handoff?: {
    onContent: (content: RuntimeToolInput) => void;
    /** Receives each handoff that the tool refused. */
    onRejected?: (rejection: HandoffRejection) => void;
    readCommandEvidence?: ReadCommandEvidence;
    readToolResults?: ReadToolResults;
  };
  /** The stream-start handoff decision, shared by top-level and nested calls. */
  refuseAfterHandoff?: (call: ToolCall) => ToolResult | undefined;
  /** Lands the changes of the agent's work copy for its admitted handoff, and answers why the handoff is refused. Absent
   *  when nothing has to land. */
  landHandoff?: (signal?: AbortSignal) => Promise<ToolResult | undefined>;
  /** Generic live execution-output channel. Tools may report ephemeral,
   *  accumulated, tail-capped output here while work is still running. */
  onExecutionOutput?: (text: string) => void;
  /** Session-scoped scratchpad directory (`<sessionDir>/scratch`) for agent
   *  scratch scripts and temp files. Disposable workspace deleted with the
   *  session; nothing projects from it. The bash tool creates it lazily (and
   *  installs the `bun` shim in binary mode) before spawning. */
  scratchDir?: string;
  /** Standalone-valid fork source. Durable parents refresh their committed tree,
   *  exclude an open suffix exchange, and reject malformed retained history.
   *  Ephemeral parents heal their in-memory history. Provider reasoning is
   *  stripped from both forms before a child seed is written. */
  snapshotConversation?: () => Promise<ConversationMessage[]>;
  /** The loop's one context admission budget. Dispatch tools size and charge
   *  the results they deliver against it at the moment a child completes. */
  contextAdmission?: ContextAdmission;
  /** Logical names of the tools this agent may call, for dispatch inheritance and validation. */
  availableTools?: ReadonlySet<string>;
  /** Logical names of the tools this agent holds but cannot use now, which a general clone inherits with their cause. */
  unavailableTools?: ReadonlySet<string>;
  /** The agent check of the request in flight (ARCH-CONTEXT-033), for text that only this agent reads, such as a
   *  tool result or a skill load. Absent where no request surface exists. */
  capabilities?: CapabilityCheck;
  /** Maps between the names this request's surface advertised to the provider and the logical
   *  registration ids grants and policy use. A logical id with no presented tool maps to itself. */
  toolNames?: ToolNameMap;
  /** What this loop has read of each file, so an edit can warn about stale or partial evidence. In memory only. */
  readLedger?: FileReadLedger;
  /** The tool_use block's ID from the LLM response. Present on every dispatched call (`DispatchedToolContext`). */
  toolUseId?: string;
  /** Set per-call by executePreparedTool: the UTF-8 bytes of text this call's result can hold before the
   *  tool-output boundary cuts it, which is that boundary's per-result cap less the notices dispatch prepends. A
   *  tool that pages its own output, such as read, fits each window within it. Absent outside dispatch, where the
   *  boundary's whole cap applies. */
  outputByteBudget?: number;
  /** Provider request that emitted the tool_use block. */
  modelRequestId?: string;
  /** Resolves image labels in the current request and its conversation. Absent outside a turn dispatcher. */
  servedImages?: Pick<import("../llm/image-ids.js").ServedImages, "resolve">;
  /** Tool-use id this runner nests under (constant per runner; absent at top
   *  level). With `modelRequestId` it is the identity pair every durable fact
   *  of this call must echo, or startup replay rejects the ledger. */
  parentToolUseId?: string;
  /** Stable directory scope for dropped output under `agent-outputs/` of the project's data folder. */
  artifactScopeId: string;
  /** Stable scope for remote search result references. */
  retrievalSessionId: string;
  /** Durable Flywheel session identity when this tool call belongs to one. */
  sessionId?: string;
  /** Durable conversation-tree identity. */
  conversationId?: string;
  /** Opens this tool's private values, which the calls of one batch share.
   *  Absent outside a durable result batch. */
  openToolState?: () => Promise<ToolStateBatch>;
  /** Settles once every earlier call of the same tool in the same model
   *  message has ended in any way, with its private change reserved. Calls
   *  can reach their handlers out of order, so a tool whose calls build on
   *  each other waits here. Absent outside a turn dispatcher. */
  earlierCallsEnded?: () => Promise<void>;
  /** Commits all canonical messages pushed so far to the conversation tree. */
  flushCanonicalMessages?: (protectedToolUseIds?: ReadonlySet<string>) => Promise<void>;
  /** Background-task registry for deferring tools such as subagent. The
   *  workflow variant additionally gates handoff on pending subagent
   *  notification batches via the `kind === "workflow"` discriminant. */
  backgroundTasks?: BackgroundWorkRegistry;
  /** Durable session event writer used for file lineage and other typed facts. */
  sessionEventWriter?: SessionFactWriter;
  /** Read-only shared runtime state. Non-session writes use module-owned
   *  authorities bound to the process's shared writer lane. */
  sessionEventStore?: AsyncEventStateReadSurface;
  /** Exact asynchronous state reads for interactive tool observations. */
  projectionReader?: AsyncEventStateReadSurface;
  /** Capability boundary for this call (see CapabilityAccess). Present wherever
   *  a host owns a capability policy; a realm that owns none wires none, and a
   *  tool that needs no optional capability never consults it. */
  capabilityAccess?: CapabilityAccess;
  /** The wake hop of the turn this call runs in: the number of steps in the
   *  chain of session messages that led to it (`hopAfter`). A message this
   *  turn sends carries it. Absent outside a loop, where every turn is hop 0. */
  turnHop?: () => number;
  /** The held tree of this session's conversation, for a tool that reads what
   *  this session already read. It also holds the entries from before a
   *  context reset, which the model no longer sees. Absent where no durable
   *  tree holds the history. */
  committedTree?: () => Promise<CommittedTree>;
  /** Counts one model request that this call sends itself against the agent's turn budget (PI-AGENT-019). Call it before
   *  each send. False, with nothing counted, when the budget is spent: the request must not be sent. An agent with no
   *  budget, such as a root chat, always gets true. Absent outside a loop. */
  chargeModelRequest?: () => boolean;
  /** True when the assistant turn that issued this call committed user-visible
   *  text (a non-empty text block). Read after the assistant-commit gate by
   *  tools that must not surface UI with no visible context (ask_user).
   *  Absent in tool contexts without a turn commit path. */
  turnHasVisibleText?: () => boolean;
}

/** A function that only scripts call, as one request plans it (ARCH-TOOLS-083). */
export interface ScriptFunction {
  /** What a call runs. Its name is the one that the records and the gates of a call use. */
  readonly tool: RuntimeTool;
  /** The exact registration, whose capabilities admit each call. */
  readonly registrationId: string;
  /** Every call answers with a refusal, because this agent may not use the function. */
  readonly refused?: true;
  /** Its registration's `recordsWhenTaken`. */
  readonly recordsWhenTaken?: true;
  /** Its registration's `callSummary`. */
  readonly callSummary?: (input: RuntimeToolInput) => RuntimeToolInput;
}

/** Opens a nested batch that runs a tool's own calls under this call's id. */
export type CreateNestedToolDispatchBatch = (options: {
  readonly tools: ReadonlyMap<string, RuntimeTool>;
  /** The functions that only scripts call, by the name that a script calls each one by. */
  readonly functions?: ReadonlyMap<string, ScriptFunction>;
  readonly parentToolUseId: string;
  readonly modelRequestId?: string;
  /** Ends the calls of the batch in place of the outer call's own signal, for work that can outlive its call. */
  readonly signal?: AbortSignal;
  readonly onNestedStart?: (breadcrumb: string) => void;
  /** The number of the first call, for work that an earlier build began. */
  readonly firstCall?: number;
  /** What such work keeps of its own launch in place of the context's: its directory and the files that it saw. */
  readonly own?: Pick<ToolContext, "executionCwd" | "readLedger">;
}) => NestedToolDispatchBatch;

/** The script behind a nested call, for a call whose work can outlive it. */
interface CallingScript extends CallExchange {
  /** Settles with the outcome on the call's record once that record is stored, or with undefined when the store refused
   *  it. The calls that the end of their script leaves to record settle together, after the last one. */
  readonly recorded: Promise<ToolOutcome | undefined>;
  /** States, for the script's result, the work that the call leaves running if its script ends now, or none. Undefined
   *  takes the statement back, so the call counts as one that can still have an effect. `childSessionId` names the child
   *  session that the call waits for, which a call that crosses a planned replacement waits for again. */
  readonly outlives: (work: readonly string[] | undefined, childSessionId?: string) => void;
  /** The child session of a call that an earlier build made. The call waits for that child and starts none. */
  readonly reconnects?: string;
}

/** The context that the turn dispatcher hands the dispatch seam for one call, in the foreground, in the background,
 *  and in a nested batch, which passes the factory on to each nested call. */
export type ToolDispatchContext = ToolContext & {
  createNestedToolDispatchBatch: CreateNestedToolDispatchBatch;
  /** The `ServingAttempt.toolResultWireBytes` of the route that served the request whose call this is. */
  toolResultWireBytes?: number;
  /** The number of tool calls of the assistant message that holds this call. Known only to a call that
   *  `deferUntilAssistantCommitted` holds until that message is committed. */
  messageCallCount?: () => number;
  /** Settles once the assistant message that holds this call is committed and durable, and never for a message whose
   *  append failed, so a waiter races it with the end of its own work. A nested batch holds a script's call of a
   *  `deferUntilAssistantCommitted` tool on it (ARCH-TOOLS-079). */
  assistantCommitted: () => Promise<void>;
  /** Set for a call that a script made. */
  script?: CallingScript;
};

/** The context a tool executes with: the dispatch seam (`executePreparedTool`) names the call. */
export type DispatchedToolContext = ToolDispatchContext & {
  toolUseId: string;
};

export interface BashOperations {
  writeScript(path: string, content: string): Promise<number>;
  deleteScript(path: string): Promise<void>;
  ensureDir(path: string): void;
  writeExecutable(path: string, content: string): Promise<void>;
}
