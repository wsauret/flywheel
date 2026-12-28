import { randomUUID } from "node:crypto"
import { Result, Schema } from "effect"
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js"
import { answerSchema, checkAnswer, type AnswerSchema } from "../../../infra/definitions/answer-schema.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import { parseToolArguments } from "../../../infra/providers/llm/json-parse.js"
import type { ModuleRuntimeServices } from "../../agent-runtime/request/module-services/module-runtime-services.js"
import { formatAgentFailure } from "../../agent-runtime/runner/failure-message.js"
import { createAgentGeneration } from "../../agent-runtime/runner/turn-host/host.js"
import { toScriptValue } from "../../agent-runtime/tools/results/script-value.js"
import type { DispatchedToolContext, RuntimeTool, ToolResult } from "../../agent-runtime/tools/types.js"
import { failureTerminal, type RoleHold, type RunnableAgentOptions } from "../../agent-runtime/types.js"
import { SCRIPT_MODEL_CALL_ROLE_ID } from "../../config/roles.js"
import { redactMessage } from "../../session/conversation/redact-message.js"
import type { ConversationDedup } from "../../session/diagnostics/provider-request-audit-recorder.js"

const log = Log.create({ service: "code-mode" })

// The guide, the attempts, and their retry text are adapted from the `llm()` of opencode at
// 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT). THIRD-PARTY-NOTICES.md names the files.

/** The requests of one call: the first answer and two that correct it. */
const ATTEMPTS = 3

/** The same text for every call, so calls share a cached prefix. What a script passes is data in the user message. */
const SYSTEM_PROMPT = `You answer one task that a program gives you. A program reads your answer, not a person.

The message holds the task in <prompt>. When it holds <instructions>, follow them in how you do the task. When it holds <answer_schema>, answer with exactly one JSON object that matches that JSON Schema, with no code fence and no other text. Otherwise answer with only what the task asks for: no preamble, no comment, and no question back. When <problems> is there, your previous answer had those problems, so answer again without them.`

const guide = (has: CapabilityCheck): string => `\`await llm(prompt, { system?, schema?, label? })\` in a script makes one model call that runs no tools and sees only what you pass, not this conversation. It resolves to the answer text, or with \`schema\` (a JSON Schema) to the checked value, so do not parse it. \`system\` is an instruction separate from \`prompt\`, and \`label\` names the call on its row. Use it for judgement that code cannot make over data that the script already has: classify, extract or summarize. Each call carries a fixed overhead, so one call over a list is better than one call for each short item. It is for a one-off judgement or a few calls. ${has("workflow") ? "For model work over many items, use a workflow, so that the person sees and controls it." : "Ask the person before model work over many items."} The call rejects when it gets no answer, or no answer that matches \`schema\` after ${ATTEMPTS} attempts.`

const ModelCallInput = Schema.Struct({
  prompt: Schema.String,
  system: Schema.optionalKey(Schema.String),
  schema: Schema.optionalKey(Schema.Unknown),
})

/** The function that scripts call as `llm()`, with the given handler behind it. Every agent of a tree reads the same
 *  bytes (ARCH-CONTEXT-018). */
export function modelCallWith(execute: RuntimeTool["execute"], has: CapabilityCheck): RuntimeTool {
  return {
    name: "llm",
    action: "shell_exec",
    description: guide(has),
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1 },
        system: { type: "string" },
        schema: { type: "object", additionalProperties: true },
        label: { type: "string" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    isConcurrencySafe: true,
    // The provider stream has its own stall watchdog, and an answer that is still written is not stalled.
    unboundedDuration: true,
    execute,
  }
}

const failed = (content: string) => ({ outcome: "error", content }) satisfies ToolResult

const section = (name: string, text: string | undefined): string[] => text === undefined ? [] : [`<${name}>\n${text}\n</${name}>`]

/** The failures of calls that ended before a request was sent. One script can repeat the same one a thousand times. */
const unsentCalls = coalesceRepeats<{ readonly toolUseId: string; readonly failureKind: string }>({
  windowMs: 60_000,
  first: (_key, failure) => { log.warn("script model call failed before a request", failure) },
  repeated: (_key, { count, windowMs, events }) => { log.warn("script model call failed before a request again", { count, windowMs, failureKind: events[0]?.failureKind }) },
})

/** Runs the `llm()` calls of one agent's scripts. Each attempt is one request of the shared one-shot runner, as an agent
 *  of the chat tree's shared host, that starts from nothing but the script's text (ARCH-TOOLS-086). So a call keeps no
 *  state, and it is safe to repeat. */
export function createScriptModelCall(services: ModuleRuntimeServices): RuntimeTool["execute"] {
  const roleHold: RoleHold = {}
  // The tools of the tree are about 34 KB of each request, so the calls store them once.
  const dedup: ConversationDedup = {}
  const { sessionId, sessionEventWriter: writer, projectionReader: reader } = services
  const onUsage = services.onBackgroundEvent ?? services.onEvent

  /** Runs one attempt for the call that `context` names, which `problems` tells what was wrong with the last answer.
   *  Resolves to the answer text and the model that served it, or to the call's failed result. */
  const ask = async (task: readonly string[], problems: string | undefined, { signal, toolUseId, executionCwd, chargeModelRequest }: DispatchedToolContext): Promise<ToolResult | { readonly text: string; readonly model: string | undefined }> => {
    const streamId = randomUUID()
    const content = [...task, ...section("problems", problems)].join("\n\n")
    const answer: string[] = []
    let model: string | undefined
    let sent = false
    let spent = false
    const { terminal } = await createAgentGeneration<RunnableAgentOptions>({ createRunner: services.createRunner }).runTurn({
      createContextOptions: () => ({
        purpose: { kind: "script-model-call", prompt: { kind: "literal", systemPrompt: SYSTEM_PROMPT } },
        requestSelection: (roles) => ({ roleId: SCRIPT_MODEL_CALL_ROLE_ID, ...roles.get(SCRIPT_MODEL_CALL_ROLE_ID) }),
        roleHold,
        ...(services.resolveRoles ? { resolveRoles: services.resolveRoles } : {}),
        ...(services.captureProviderConnection ? { captureProviderConnection: services.captureProviderConnection } : {}),
        moduleSelection: services.moduleSelection,
        captureRuntimeConfig: services.captureRuntimeConfig,
        awaitModelAccessSettled: services.awaitModelAccessSettled,
        ...(services.capabilityAccess ? { capabilityAccess: services.capabilityAccess } : {}),
        userDataRoot: services.userDataRoot,
        accountHome: services.accountHome,
        projectRoot: services.projectRoot,
        stateDir: services.stateDir,
        executionCwd,
        ...(services.usageProfile ? { usageProfile: services.usageProfile } : {}),
        ...(services.usageObserver ? { usageObserver: services.usageObserver } : {}),
        // Its session surface names the tree's root, whose shared host serves the request. The request runs no tool, so it
        // does not depend on the environment that the agent works in.
        runtimeSurfaces: { ...services.inheritableRuntimeSurfaces, executionEnvironment: undefined },
        memorySnapshot: null,
        maxLLMCalls: 1,
        // The provider walk can send the attempt again after a fault, and every request that it sends counts.
        requestCaller: {
          admitDispatch() {
            spent = chargeModelRequest?.() === false
            sent ||= !spent
            return !spent
          },
        },
        lifecycle: { kind: "one-shot", ...(signal ? { signal } : {}) },
        conversation: {
          kind: "replay",
          priorMessages: [redactMessage({ kind: "user", content, origin: "system" }, false)],
          providerSessionKey: streamId,
          ...(sessionId && writer && reader ? { sessionId, requestAccounting: { owner: { kind: "session", sessionId }, streamId, parentToolUseId: toolUseId, writer, reader, dedup } } : {}),
        },
        auditObserver: (fact) => {
          if (fact.type === "model.requested") model = fact.payload.model
          services.auditObserver?.(fact)
        },
        onEvent: (event) => {
          if (event.type === "model.usage.measured") onUsage(event)
          else if (event.type === "model.assistant_message.recorded") for (const block of event.data.message?.content ?? []) if (block.type === "text") answer.push(block.text)
        },
      }),
      message: "",
      resilience: { recordsFailure: true, ...(signal ? { signal } : {}) },
    })
    const failure = failureTerminal(terminal)
    if (failure === null) return { text: answer.join("").trim(), model }
    // The store refused a record of the request, which ends the script as a refused record of any call does.
    if (failure.kind === "local_persistence_error") throw failure.error
    if (failure.kind === "aborted") return { outcome: "interrupted", content: "The script ended before the model answered." }
    // The stream record of a request that was sent already states its failure.
    if (spent || !sent) {
      const failureKind = spent ? "budget_spent" : failure.kind
      unsentCalls.observe(`${sessionId}:${failureKind}`, { toolUseId, failureKind })
    }
    if (spent) return failed(`llm() was not sent: this agent has used its budget of model requests, and each request of an llm() call counts as one.${problems === undefined ? "" : ` The last answer did not match the schema:\n${problems}`}`)
    return failed(`llm() got no answer: ${formatAgentFailure(failure)}`)
  }

  return async (input, context) => {
    const { prompt, system, schema } = Schema.decodeUnknownSync(ModelCallInput)(input)
    const compiled = schema === undefined ? undefined : answerSchema(schema)
    if (compiled && Result.isFailure(compiled)) return failed(`llm(): ${compiled.failure}`)
    const expected = compiled?.success
    const task = [
      ...section("instructions", system),
      ...section("prompt", prompt),
      ...section("answer_schema", expected && JSON.stringify(expected.json)),
    ]
    let problems: string | undefined
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const reply = await ask(task, problems, context)
      if ("outcome" in reply) return reply
      const { text, model } = reply
      const checked = readAnswer(expected, text)
      if (Result.isSuccess(checked)) return { outcome: "ok", content: text, scriptValue: checked.success, ...(model === undefined ? {} : { details: { targetName: model } }) }
      if (!expected) return failed(`llm() got no answer: ${checked.failure}`)
      problems = checked.failure
    }
    return failed(`llm() did not return a value that matches the schema after ${ATTEMPTS} attempts:\n${problems}`)
  }
}

/** The value of an answer, or what is wrong with it. */
function readAnswer(expected: AnswerSchema | undefined, text: string): Result.Result<NonNullable<ToolResult["scriptValue"]> | null, string> {
  if (text === "") return Result.fail("- the answer was empty")
  if (!expected) return Result.succeed(text)
  const { input, parseError } = parseToolArguments(text)
  if (parseError !== undefined) return Result.fail(`- the answer is not one JSON object: ${parseError}`)
  return Result.map(checkAnswer(expected, input), toScriptValue)
}
