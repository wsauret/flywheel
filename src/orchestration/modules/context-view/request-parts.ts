import { redactDeep } from "../../../infra/redact-secrets.js"
import { runInTaskSlices } from "../../../infra/process/task-scheduling.js"
import type { ContentBlock, ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import { isProgressUpdate } from "../../../infra/providers/llm/anthropic-narration.js"
import type { LlmToolOutputPart } from "../../../infra/providers/llm/tool-output-part-schema.js"
import { reasoningSummaryText } from "../../../infra/substrate/output/assistant-content-runs.js"
import type { ContextGroupId, ContextPart } from "../../../protocol/modules/context-view.js"
import { isPromptSectionSwitch, type KernelPromptSectionId, type PromptSection } from "../../../protocol/settings/prompt-sections.js"
import { conversationTokenWork, type TokenCountingPolicy } from "../../agent-runtime/compaction/token-counter.js"
import { transportHistory } from "../../agent-runtime/llm/history/provider-history.js"
import { imageLabel } from "../../agent-runtime/llm/image-ids.js"
import { renderSystemPrompt, SYSTEM_PROMPT_SEPARATOR, type SystemPromptTiers } from "../../agent-runtime/llm/system-prompt-tiers.js"
import type { PersonMessageLabeler } from "../../session/history/person-words.js"
import type { ProviderRequestPromptReconstruction } from "../../agent-runtime/loop/provider-request-audit-reconstruction.js"
import { promptUpdateLabel } from "../../agent-runtime/request/prompt/prompt-baseline.js"
import { INSTRUCTION_FILES_PART, joinSystemPromptParts } from "../../agent-runtime/request/prompt/system-prompt.js"
import { turnReminderMode } from "../../agent-runtime/request/prompt/turn-reminders.js"
import type { ConversationPromptBaseline } from "../../session/conversation-records/conversation-prompt-baseline.js"
import type { ProviderRequestAuditEntry, ProviderRequestAuditTool } from "../../session/runtime-facts/provider-request-audit-types.js"

/** One part of a request with its text, and with its size as a local count, not yet a share of the request's total. Its
 *  id is never the id of a group, because the clients keep the open groups and the open parts in one set. */
interface CountedPart extends ContextPart {
  readonly group: ContextGroupId
  /** The part's bytes as they were sent, before any masking. Empty when the record keeps none. */
  readonly text: string
  /** Set on a message that the person typed. The transcript shows it as it was sent and masks every other text
   *  (`redactMessage`). */
  readonly typed?: true
}

type UserMessage = Extract<ConversationMessage, { kind: "user" }>
type AssistantMessage = Extract<ConversationMessage, { kind: "assistant" }>

const OWN_INSTRUCTIONS: KernelPromptSectionId = "own-instructions"
const TIERS: readonly (keyof SystemPromptTiers)[] = ["stable", "session", "conversation"]

/** Whether `baseline` is the fixed prompt that a request sent as `systemPrompt`. */
export function isPromptOf({ parts }: Pick<ConversationPromptBaseline, "parts">, systemPrompt: string): boolean {
  return renderSystemPrompt(joinSystemPromptParts(parts)) === systemPrompt
}

// ── The system prompt ────────────────────────────────────────────

type SystemPart = Pick<CountedPart, "id" | "group" | "name" | "section" | "text">

type MovedTiers = ReadonlyMap<keyof SystemPromptTiers, string>

const carriesTier = (message: ConversationMessage, tier: string): boolean =>
  message.kind === "user" && message.framing === "agent-host" && typeof message.content === "string" && message.content.includes(tier)

/** The tiers of the fixed prompt that the shared engine host sent in a message in place of the system prompt, with their
 *  texts. The message shows the move, because the engine's own record of it arrives only with the response. */
function movedTiers(baseline: Pick<ConversationPromptBaseline, "parts"> | undefined, messages: readonly ConversationMessage[]): MovedTiers {
  const tiers = joinSystemPromptParts(baseline?.parts ?? [])
  return new Map(TIERS.flatMap((tier) => tiers[tier] !== "" && messages.some((message) => carriesTier(message, tiers[tier])) ? [[tier, tiers[tier]] as const] : []))
}

/** The line breaks at the head of a passage, with the rule of a separator when one stands there. */
const PASSAGE_BREAK = /^\n+(?:---\n+)?/

/** The system prompt by the sections that the conversation recorded with it, each with all of its passages in their
 *  order. A prompt that was recorded without sections stands by the labels of its parts, and one that no conversation
 *  recorded stands whole. A moved tier stands with the messages alone. The line breaks before a passage, with or
 *  without a rule, belong to the text before it, so each section opens with its own words and its passages stand
 *  apart. */
function systemParts(systemPrompt: string, baseline: Pick<ConversationPromptBaseline, "parts"> | undefined, moved: MovedTiers, sections: ReadonlyMap<string, PromptSection>): readonly SystemPart[] {
  if (systemPrompt === "") return []
  if (baseline === undefined) return [{ id: "part:System prompt", group: "system", name: "System prompt", text: systemPrompt }]
  const found = new Map<string, SystemPart>()
  const add = (part: SystemPart): void => {
    const held = found.get(part.id)
    found.set(part.id, held === undefined ? part : { ...held, text: held.text + part.text })
  }
  const parts = TIERS.flatMap((tier) => moved.has(tier) ? [] : baseline.parts.filter((part) => part.tier === tier))
  const sent = parts.map(({ text }) => text).join(SYSTEM_PROMPT_SEPARATOR)
  let end = 0
  // A separator stands between two parts. Inside one part, a recorded run holds the break before it (`joinRuns`).
  const passages = parts.flatMap(({ label, text, runs = [{ length: text.length }] }, index) => {
    if (index > 0) end += SYSTEM_PROMPT_SEPARATOR.length
    return runs.map((run) => {
      const start = end + (PASSAGE_BREAK.exec(sent.slice(end))?.[0].length ?? 0)
      end += run.length
      return { label, start, id: "section" in run ? run.section : undefined }
    })
  })
  for (const [index, { label, start, id }] of passages.entries()) {
    const section = id === undefined ? undefined : sections.get(id)
    const ownFiles = id === OWN_INSTRUCTIONS || label === INSTRUCTION_FILES_PART
    add({
      ...id === undefined || ownFiles ? { id: `part:${label}`, name: label } : { id: `section:${id}`, name: section?.name ?? label },
      group: ownFiles ? "files" : "system",
      ...section === undefined ? {} : { section: isPromptSectionSwitch(section.id) ? { switch: section.id } : { because: section.because ?? section.description } },
      text: sent.slice(start, passages[index + 1]?.start),
    })
  }
  return [...found.values()]
}

// ── Messages ─────────────────────────────────────────────────────

const FRAMING_NAMES = {
  claude: "Model reminder",
  model: "Model reminder",
  "agent-host": "Text of the agent engine",
  "tool-notice": "Tool notice",
  reminder: "Environment or date reminder",
  "turn-context": "Turn context",
} as const satisfies { readonly [framing in NonNullable<UserMessage["framing"]>]: string }

/** What a message that Flywheel added states, from the framing and the marker that its producer wrote. Another text can
 *  hold a copy of a marker, so only an entry with the framing is read for one. */
function addedName(message: UserMessage): string {
  const content = message.framing === "turn-context" && typeof message.content === "string" ? message.content : ""
  const mode = turnReminderMode(content)
  if (mode !== undefined) return `Mode reminder: ${mode}`
  const updated = promptUpdateLabel(content)
  if (updated !== undefined) return `Update of ${updated}`
  if (message.runtimeNotice) return "Notice about agents and waits"
  if (message.backgroundNotificationIds?.length) return "Background result"
  return message.framing === undefined ? "Message from Flywheel" : FRAMING_NAMES[message.framing]
}

const isPrivateThought = (block: ContentBlock): boolean => block.type === "reasoning" || (block.type === "thinking" && !isProgressUpdate(block))

function blockText(block: ContentBlock | LlmToolOutputPart): string {
  switch (block.type) {
    case "text": return block.text
    case "image": return imageLabel(block)
    case "thinking": return block.thinking
    // The input is masked field by field, as the transcript does it, before JSON escapes can split a secret.
    case "tool_use": return `[${block.name}]\n${JSON.stringify(redactDeep(block.input), null, 2)}`
    case "reasoning": return ""
  }
}

function messageText({ content }: ConversationMessage): string {
  if (typeof content === "string") return content
  // SAFETY: a stored message holds one of the two block unions, and `blockText` reads both.
  const blocks: readonly (ContentBlock | LlmToolOutputPart)[] = content
  return blocks.filter((block) => block.type === "text" || block.type === "image" || !isPrivateThought(block)).map(blockText).join("\n\n")
}

const holdsImage = ({ content }: ConversationMessage): boolean => typeof content !== "string" && content.some((block: ContentBlock | LlmToolOutputPart) => block.type === "image")

function assistantName({ content }: AssistantMessage): string {
  const calls = typeof content === "string" ? [] : [...new Set(content.flatMap((block) => block.type === "tool_use" ? [block.name] : []))]
  return calls.length === 0 ? "Agent" : `Agent, with calls of ${calls.join(", ")}`
}

/** The readable text of the private reasoning that the request replays, and whether some of it is unreadable. */
function privateReasoning(messages: readonly ConversationMessage[]) {
  const blocks = messages.flatMap((message) => message.kind === "assistant" && typeof message.content !== "string" ? message.content.filter(isPrivateThought) : [])
  const texts = blocks.flatMap((block) => {
    const text = block.type === "thinking" ? block.redacted ? "" : block.thinking : block.type === "reasoning" ? reasoningSummaryText(block) : ""
    return text === "" ? [] : [text]
  })
  const unreadable = blocks.some((block) => block.type === "reasoning" || (block.type === "thinking" && (block.redacted === true || block.thinking === "")))
  return { exists: blocks.length > 0, text: texts.join("\n\n"), unreadable }
}

async function messageParts(recorded: readonly ConversationMessage[], moved: MovedTiers, policy: TokenCountingPolicy, labels?: PersonMessageLabeler): Promise<readonly CountedPart[]> {
  const messages = transportHistory(recorded, labels)
  // The provider wording is already in the text, so the count must not add it again.
  const counts = await runInTaskSlices("context-view", conversationTokenWork(messages.map((message) => {
    if (message.kind !== "user") return message
    const { producer: _worded, ...sent } = message
    return sent
  }), policy))
  const tools = new Map(messages.flatMap((message) => message.kind === "assistant" && typeof message.content !== "string"
    ? message.content.flatMap((block) => block.type === "tool_use" ? [[block.id, block.name] as const] : []) : []))
  const reasoning = privateReasoning(messages)
  const reasoningTokens = counts.reduce((sum, count) => sum + count.reasoning, 0)
  const named = (message: ConversationMessage): Pick<CountedPart, "group" | "name" | "typed"> => {
    if (message.kind === "assistant") return { group: "conversation", name: assistantName(message) }
    if (message.kind === "toolResult") return { group: "conversation", name: `Result of ${tools.get(message.toolUseId) ?? "a call"}` }
    if (message.kind === "user" && message.producer?.kind === "session") return { group: "conversation", name: `Message from ${message.producer.envelope.name}` }
    if (message.kind === "user" && message.producer?.kind === "launch") return { group: "conversation", name: "Assignment" }
    if ([...moved.values()].some((tier) => carriesTier(message, tier))) return { group: "added", name: "Part of the system prompt" }
    if (message.kind === "user" && (message.origin === "system" || message.framing !== undefined)) return { group: "added", name: addedName(message) }
    return { group: "conversation", name: "You", typed: true }
  }
  // The reminders go out without the attributes that name them, so the recorded entry names each part. The lowering
  // keeps every user entry in its order and adds only a last one of its own.
  const recordedUsers = recorded.filter((message) => message.kind === "user").values()
  return [
    ...reasoning.exists ? [{
      id: "reasoning", group: "conversation" as const, name: "Private reasoning", tokens: reasoningTokens, text: reasoning.text,
      ...reasoning.unreadable ? { missing: { extent: reasoning.text === "" ? "all" as const : "some" as const, reason: "The model's provider encrypts this reasoning, so nobody can read it here." } } : {},
    }] : [],
    ...messages.flatMap((message, index): CountedPart[] => {
      const text = messageText(message)
      const source = message.kind === "user" ? recordedUsers.next().value ?? message : message
      // An answer that holds private reasoning alone has no row of its own.
      return text === "" && message.kind === "assistant" ? [] : [{
        id: `message:${index}`, ...named(source), tokens: counts[index]?.content ?? 0, text,
        // The record does not state whether the model takes images, so the reason names both cases.
        ...holdsImage(message) ? { missing: { extent: "some", reason: "Each image label went out with the image itself, which this view does not show. A model that takes no images received a note in place of both." } } : {},
      }]
    }),
  ]
}

// ── The request ──────────────────────────────────────────────────

/** One tool as the provider received it. A custom tool goes out with a grammar in place of its schema, and the record
 *  keeps only the hash of that grammar. */
function toolPart({ name, kind, description, input_schema }: ProviderRequestAuditTool, policy: TokenCountingPolicy): CountedPart {
  const held = { id: `tool:${name}`, group: "tools" as const, name }
  if (kind === "custom") {
    return {
      ...held, tokens: policy.countText(JSON.stringify({ name, description })), text: description,
      missing: { extent: "some", reason: "This tool also states the grammar of its input. The record of the request holds a fingerprint of the grammar and not its text." },
    }
  }
  return { ...held, tokens: policy.countText(JSON.stringify({ name, description, input_schema })), text: `${description}\n\n${JSON.stringify(input_schema, null, 2)}` }
}

/** What the engine between Flywheel and the provider added, which its record names without the text (ARCH-CONTEXT-008).
 *  A tier that it moved is no addition: its text stands with the messages (`movedTiers`). */
function engineParts({ response }: ProviderRequestAuditEntry): readonly CountedPart[] {
  const engine = response?.transportContext
  return (engine?.additions ?? []).flatMap((addition, index) => (addition.part !== "system" && addition.part !== "message") || addition.kind === "system-tier:conversation" ? [] : [{
    id: `engine:${index}`, group: "added" as const, name: `${engine?.identity}: ${addition.kind}`, tokens: null, text: "",
    missing: { extent: "all" as const, reason: "The engine that sent this request added or changed this part. Its record holds the name and not the text." },
  }])
}

/**
 * Splits one rebuilt request into its parts, each with a local count of its tokens. Nothing here renders a prompt: the
 * text is the recorded request, `baseline` is the fixed prompt that it sent, when a conversation recorded one, and
 * `sections` is the one composed list (ARCH-CONTEXT-051, ARCH-CONTEXT-052).
 */
export async function requestParts(input: {
  readonly entry: ProviderRequestAuditEntry & Pick<Required<ProviderRequestAuditEntry>, "prompt">
  readonly rebuilt: ProviderRequestPromptReconstruction
  readonly baseline: Pick<ConversationPromptBaseline, "parts"> | undefined
  readonly sections: readonly PromptSection[]
  readonly policy: TokenCountingPolicy
}): Promise<readonly CountedPart[]> {
  const { entry, rebuilt, policy } = input
  const lost = rebuilt.kind === "unavailable" ? "The release that sent this request did not keep its messages."
    : rebuilt.unverifiedReason === undefined ? undefined : `The messages of this request cannot be rebuilt: ${rebuilt.unverifiedReason}`
  const { estimatedContextTokens, attemptStaticTokens } = entry.prompt
  // SAFETY: a request without `unverifiedReason` rebuilds to the canonical messages of its history.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the reconstruction states its messages as unknown for the audit's printers
  const messages = lost === undefined && rebuilt.kind === "reconstructed" ? rebuilt.messages as readonly ConversationMessage[] : undefined
  const moved = movedTiers(input.baseline, messages ?? [])
  return [
    ...systemParts(rebuilt.systemPrompt, input.baseline, moved, new Map(input.sections.map((section) => [section.id, section]))).map((part) => ({ ...part, tokens: policy.countText(part.text) })),
    ...rebuilt.tools.map((tool) => toolPart(tool, policy)),
    ...messages !== undefined
      ? await messageParts(messages, moved, policy, rebuilt.kind === "reconstructed" ? rebuilt.personMessageLabels?.() : undefined)
      : [{ id: "messages", group: "conversation" as const, name: "Messages", tokens: Math.max(0, Math.ceil(estimatedContextTokens - attemptStaticTokens)), text: "", missing: { extent: "all" as const, reason: lost ?? "" } }],
    ...engineParts(entry),
  ]
}

/** The groups of `parts` with sizes that add up to `total` exactly. A local count differs from the provider's by some
 *  percent, so each part takes its proportion, and the rounding of one part carries over to the next. */
export function fittedGroups(parts: readonly CountedPart[], total: number): readonly { readonly id: ContextGroupId; readonly parts: readonly ContextPart[] }[] {
  const counted = parts.reduce((sum, { tokens }) => sum + (tokens ?? 0), 0)
  let seen = 0
  let given = 0
  const fitted = parts.map(({ group, text: _read, typed: _shown, tokens, ...part }) => {
    if (tokens === null || counted === 0) return { group, part: { ...part, tokens } }
    seen += tokens
    const upTo = Math.round((seen / counted) * total)
    const share = upTo - given
    given = upTo
    return { group, part: { ...part, tokens: share } }
  })
  const order: readonly ContextGroupId[] = ["system", "tools", "files", "added", "conversation"]
  return order.flatMap((id) => {
    const held = fitted.flatMap(({ group, part }) => group === id ? [part] : [])
    return held.length === 0 ? [] : [{ id, parts: held }]
  })
}
