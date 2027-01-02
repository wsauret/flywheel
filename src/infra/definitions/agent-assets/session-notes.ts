// Adapted from the token-budget messages in OpenAI Codex `codex-rs/models-manager/models.json` (Apache-2.0). Flywheel changed this text; the replacement ledger in tests/unit/orchestration/agent-runtime/session-notes-prompts.test.ts records each change. Credited in THIRD-PARTY-NOTICES.md.
import { startsAgents, type CapabilityCheck } from "../capability-text.js";
import { CHECKPOINT_PART_LIMIT_BYTES } from "../checkpoint-sections.js";

/** A root conversation records the user's design intent in its checkpoint. A child (a subagent or a workflow
 *  agent) inherits that intent from its launch, so its checkpoint holds only the working state of its save rounds
 *  (PI-AGENT-151). */
export type CheckpointRole = "root" | "child";

export interface SessionNotesPromptInput {
  /** The capabilities of the reader: the tree check for the system prompt, the agent check for a turn. */
  readonly has: CapabilityCheck;
  readonly role: CheckpointRole;
}

export const CHECKPOINT_TOOL_NAMES: ReadonlySet<string> = new Set(["checkpoint_read", "checkpoint_save", "checkpoint_replace", "checkpoint_decide"]);

/** Recovery requires all scoped checkpoint tools to be advertised. */
export function canUseCheckpoint(available: boolean, tools: { has(name: string): boolean }): boolean {
  return available && [...CHECKPOINT_TOOL_NAMES].every((name) => tools.has(name));
}

// Working state is written only in the save round before a compaction (PI-AGENT-151): mid-work saves were rarely
// read back, and a checkpoint written only at the save round recovered as well.
// The save-round notice alone states what working state holds, because that round is the only time the reader writes it.
const SESSION_NOTES_GUIDANCE_TEMPLATE = `For tasks that may span context windows, keep your working context across compaction with the checkpoint tools. {checkpoint_origin_guidance} The design intent with the user's decisions is limited to ${CHECKPOINT_PART_LIMIT_BYTES.intent.toLocaleString("en-US")} UTF-8 bytes of the text you read, and the working state to ${CHECKPOINT_PART_LIMIT_BYTES.working.toLocaleString("en-US")}; each save reports the size of both. When a write is refused, curate the part it names. {design_intent_guidance} Write working state, such as the current state, the next step, references, and working notes, only in the save round that the runtime asks for before a compaction, not while you work. Use only the scoped checkpoint tools, not Markdown files or ordinary project file tools.\n\nCompaction starts a fresh context without a generated summary; prior conversation messages are not carried into it. After a reset, recover details from the checkpoint{recall_recovery_source}.\n\nDo not mention the checkpoint{recall_bookkeeping} in user-facing messages.\n`;

const SESSION_NOTES_AUTO_COMPACT_FALLBACK_TEMPLATE = "<context_window_reminder>\nThe current context window is exhausted. Do not continue the task or give a final answer in this window. Compaction starts a fresh context without a generated summary; prior conversation messages are not carried into it. " +
  "{design_intent_state} Save the checkpoint now: call `checkpoint_save` once, with every field. " +
  "Save a concise handoff. In Current state, record the task, what is complete, and what remains. Use Open questions for unresolved questions and Next step for the next action. " +
  "In Working notes, record what you tried, what happened, and why you dropped an approach, when relevant. Leave enough detail to resume. " +
  "{skill_checkpoint_guidance} {design_intent_save_guidance} {recall_save_guidance} After saving, continue in the next context; do not use other tools in this exhausted context.\n</context_window_reminder>";

const RECALL_SAVE_GUIDANCE = "In References, save the durable entry IDs you already know for active user requests and useful evidence. Do not guess IDs or search during this save. " +
  "For important details without a known ID, put distinctive search words next to the outcome in Working notes.";
const SKILL_CHECKPOINT_GUIDANCE = 'The working state includes a short "Relevant skills" section with the exact IDs of loaded skills that still apply to ongoing work and one short reason each remains relevant. Remove skills for completed phases. Do not copy skill bodies into the checkpoint.';
/** A child's own checkpoint opens empty even when its brief restates an earlier attempt's checkpoint, and a reset
 *  opening shows it once a save wrote it, so a read before a save finds nothing new. */
const CHILD_CHECKPOINT_ORIGIN = "Your own checkpoint starts empty and holds only what you write in a save round; a fresh context opens with it when it holds content.";
/** The design intent is the one value a compacted chat agent cannot rebuild
 *  from memory and must hold exactly to revise a returned first draft
 *  (ARCH-AGENCY-015, ARCH-AGENCY-024), so the checkpoint names it and labels it. Children receive the approved
 *  version at launch (PI-AGENT-092), so a root chat writes it live only at the approval points; a draft and its
 *  refinements wait for the save round, where the whole conversation is still in context (PI-AGENT-151). */
const DESIGN_INTENT_GUIDANCE = 'Keep a clearly labeled "Design intent" section and keep it first: the user\'s request in their own words and the current understood design (purpose, feature set with the situations that the request implies, key decisions, non-goals, constraints, each rejected alternative with its reason, and each check with the agent that runs it). Write it when you ask the user to approve a design, mark it approved when the user approves it or tells you to go ahead, and write it again when the user changes it{approved_intent_readers}. Write a draft, and the changes that discussion, inspection, and experiments make to the understood intent, only in the save round before a compaction. Record each later user decision with `checkpoint_decide` when the user makes it. When the task changes, remove intent and decisions that no longer apply with `checkpoint_replace`. Keep what still applies, including rejected alternatives and replaced decisions. Never shorten what still applies just to save space. After compaction this section is the exact design intent you revise drafts against; do not reconstruct it from memory.';

/** What the save round asks of the design intent. The standing guidance states when a chat writes and approves it. */
const DESIGN_INTENT_SAVE_GUIDANCE = "Design intent: the user's request in their own words and the current understood design (purpose, feature set with the situations that the request implies, key decisions, non-goals, constraints, each rejected alternative with its reason, and each check with the agent that runs it). It is a draft; only the user approves it. Keep what still applies, including rejected alternatives and replaced decisions. Never shorten what still applies just to save space. After compaction this is the exact design intent you revise drafts against.";
const SAVED_DESIGN_INTENT = {
  none: "No design intent is saved.",
  draft: "A draft design intent is saved; null keeps it.",
  approved: "An approved design intent is saved; null keeps it and its approval.",
};
const CHILD_DESIGN_INTENT_SAVE_GUIDANCE = "Send null as the design intent: yours comes from your launch.";

function renderTemplate(template: string, { has, role }: SessionNotesPromptInput): string {
  const recall = has("recall");
  const skill = has("skill");
  return template
    .replace("{skill_checkpoint_guidance}", skill ? SKILL_CHECKPOINT_GUIDANCE : "")
    .replace("{checkpoint_origin_guidance}", role === "child" ? CHILD_CHECKPOINT_ORIGIN : "")
    .replace("{design_intent_guidance}", role === "root" ? DESIGN_INTENT_GUIDANCE : "")
    .replace("{approved_intent_readers}", startsAgents(has) ? ", because the agents that you start receive the approved version" : "")
    .replace("{recall_save_guidance}", recall ? RECALL_SAVE_GUIDANCE : "")
    .replace("{recall_recovery_source}", recall ? ", and durable conversation recall" : "")
    .replace("{recall_bookkeeping}", recall ? " or recall" : "")
    .replace(/ {2,}/g, " ")
    .replace(/ +\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

export function renderSessionNotesGuidance(input: SessionNotesPromptInput): string {
  return renderTemplate(SESSION_NOTES_GUIDANCE_TEMPLATE, input);
}

/** The notice that asks for the save of a planned compaction. `savedDesignIntent` says what design
 *  intent the checkpoint holds, which a null design intent of the save keeps. */
export function renderSessionNotesAutoCompactFallback(input: SessionNotesPromptInput & { readonly savedDesignIntent: keyof typeof SAVED_DESIGN_INTENT }): string {
  const root = input.role === "root";
  return renderTemplate(SESSION_NOTES_AUTO_COMPACT_FALLBACK_TEMPLATE
    .replace("{design_intent_state}", root ? SAVED_DESIGN_INTENT[input.savedDesignIntent] : "")
    .replace("{design_intent_save_guidance}", root ? DESIGN_INTENT_SAVE_GUIDANCE : CHILD_DESIGN_INTENT_SAVE_GUIDANCE), input);
}
