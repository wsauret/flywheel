import { Schema } from "effect";
import type { CheckpointRole } from "../../../infra/definitions/agent-assets/session-notes.js";
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import { CHECKPOINT_PARTS, CHECKPOINT_PART_LIMIT_BYTES as LIMITS, CHECKPOINT_SECTIONS, CHECKPOINT_SECTION_TITLES as TITLES, type CheckpointPart, type CheckpointSection } from "../../../infra/definitions/checkpoint-sections.js";
import { contentEvidence } from "../../../infra/substrate/runtime-facts/content-evidence.js";
import { durableOwnerAggregate, type DurableOwner } from "../../../infra/substrate/facts/durable-owner.js";
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js";
import type { AsyncEventReadSurface } from "../../../infra/substrate/store/event-store-types.js";
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js";
import { ConversationCheckpointSchema, parseConversationCheckpointFact, parseSessionIntentInheritedFact, type CheckpointDecision, type ConversationCheckpoint } from "../persistence/conversation-checkpoint-facts.js";
import type { SessionFactWriter } from "../persistence/session-fact-writer.js";

const DecisionRemovalSchema = Schema.Struct({ remove: Schema.NonEmptyArray(Schema.NonEmptyString) });

/** A design intent as a writer may send it: `{text, approved}`, `{text}`, or the text alone. Only an explicit
 *  `approved: true` approves it; the other forms save an unapproved draft, which no child inherits (PI-AGENT-092). */
const DesignIntentInputSchema = Schema.Union([Schema.String, Schema.Struct({ text: Schema.String, approved: Schema.optionalKey(Schema.Boolean) })]);

/** A section that `replace` writes. One save writes every other section. */
export type ReplaceableSection = typeof CHECKPOINT_PARTS.intent[number];

/** What a replacement of `section` accepts: a design intent, or the removal of decisions. */
export function checkpointSectionInputSchema(section: ReplaceableSection): Schema.Schema<unknown> {
  return section === "decisions" ? DecisionRemovalSchema : DesignIntentInputSchema;
}

const { designIntent: _designIntent, decisions: _decisions, ...workingFields } = ConversationCheckpointSchema.fields;

/** One save: every section of the working state, and the text of a new design intent draft. Null, or the saved
 *  text, keeps the saved design intent with its approval. */
export const CheckpointSaveSchema = Schema.Struct({ designIntent: Schema.NullOr(Schema.NonEmptyString), ...workingFields });
type CheckpointSave = typeof CheckpointSaveSchema.Type;

function storedDesignIntent(value: unknown): ConversationCheckpoint["designIntent"] {
  const intent = Schema.decodeUnknownSync(DesignIntentInputSchema, { onExcessProperty: "error" })(value);
  return typeof intent === "string" ? { text: intent, approved: false } : { text: intent.text, approved: intent.approved ?? false };
}

export function emptyConversationCheckpoint(): ConversationCheckpoint {
  return { designIntent: { text: "", approved: false }, decisions: [], currentState: "", openQuestions: "", nextStep: "", relevantSkills: [], references: [], workingNotes: "" };
}

/** Reads the latest checkpoint across all branches. Historical versions remain in the session fact log.
 * Storage and strict decoding failures propagate; absence returns undefined. */
export async function readConversationCheckpoint(reader: AsyncEventReadSurface, owner: DurableOwner, conversationId: string): Promise<ConversationCheckpoint | undefined> {
  const aggregateId = durableOwnerAggregate(owner);
  const projection = heldProjection(reader, `conversation-checkpoint:${aggregateId}:${conversationId}`, () => createEventProjection<{ checkpoint?: ConversationCheckpoint }>(reader, {
    name: "conversation-checkpoint",
    aggregateId,
    factTypes: ["conversation.checkpoint.updated"],
    initialState: () => ({}),
    reduce(state, event) {
      const fact = parseProjectionFact(event, parseConversationCheckpointFact);
      return fact.payload.conversationId === conversationId
        ? { checkpoint: fact.payload.checkpoint }
        : state;
    },
  }));
  return (await projection.replay()).checkpoint;
}

/** Renders exactly the approved intent and decisions for a child, or nothing for a draft. */
function renderApprovedCheckpointIntent(checkpoint: ConversationCheckpoint): string | undefined {
  if (!checkpoint.designIntent.approved) return undefined;
  return renderSections(checkpoint, CHECKPOINT_PARTS.intent);
}

/** The inherited intent that a subagent's publication recorded. A subagent
 *  that a build before 2026-10-27 published has none: its intent is a message
 *  in its history, as it was. Storage and decoding failures propagate. */
export async function readRecordedInheritedIntent(reader: AsyncEventReadSurface, sessionId: string): Promise<string | undefined> {
  const aggregateId = `session:${sessionId}`;
  const projection = heldProjection(reader, `inherited-intent:${aggregateId}`, () => createEventProjection<{ intent?: string }>(reader, {
    name: "inherited-intent",
    aggregateId,
    factTypes: ["session.intent.inherited"],
    initialState: () => ({}),
    reduce: (_state, event) => ({ intent: parseProjectionFact(event, parseSessionIntentInheritedFact).payload.intent }),
  }));
  return (await projection.replay()).intent;
}

/** Captures approved parent intent with its retained checkpoint identity. The child receives no write authority.
 * Absence and draft intent contribute nothing; storage and decoding failures propagate. */
export async function readInheritedCheckpointIntent(reader: AsyncEventReadSurface, sessionId: string, conversationId: string): Promise<string | undefined> {
  const checkpoint = await readConversationCheckpoint(reader, { kind: "session", sessionId }, conversationId);
  if (!checkpoint) return undefined;
  const intent = renderApprovedCheckpointIntent(checkpoint);
  if (intent === undefined) return undefined;
  return [
    "# Inherited design intent",
    `Source session: ${sessionId}\nSource conversation: ${conversationId}\nCheckpoint SHA-256: ${contentEvidence(JSON.stringify(checkpoint)).sha256}`,
    "This approved intent and the user's decisions are read-only inherited context. Work only on your assigned task. Report conflicts to your parent; do not change the parent's checkpoint.",
    intent,
  ].join("\n\n");
}

// An id from an earlier read still identifies the same words after another write, regardless of field order.
const decisionId = ({ date, words, replaces }: CheckpointDecision): string =>
  contentEvidence(JSON.stringify([date, words, replaces])).sha256.slice(0, 16);

function remainingDecisions(decisions: readonly CheckpointDecision[], remove: readonly string[]): readonly CheckpointDecision[] {
  const removed = new Set(remove);
  const found = new Set<string>();
  const remaining = decisions.filter(decision => {
    const id = decisionId(decision);
    if (!removed.has(id)) return true;
    found.add(id);
    return false;
  });
  if (found.size !== removed.size) throw new Error("Unknown decision ID. Read decisions with checkpoint_read and retry with current IDs. Nothing was changed.");
  return remaining;
}

const renderDecision = (decision: CheckpointDecision): string => `## ${decision.date}\n\n${decision.words}\n\nReplaces: ${decision.replaces ?? "None"}\n\nDecision ID: ${decisionId(decision)}`;
/** The decisions as the agent reads them, oldest first, without their section heading: the text that `checkpoint_read`
 *  pages (PI-AGENT-162). */
export const renderCheckpointDecisionEntries = (decisions: readonly CheckpointDecision[]): string => decisions.map(renderDecision).join("\n\n");
const renderDecisions = (decisions: readonly CheckpointDecision[]): string => `# ${TITLES.decisions}\n\n${renderCheckpointDecisionEntries(decisions)}`;

const SECTION_RENDERERS = {
  designIntent: ({ designIntent }) => `# ${TITLES.designIntent} (${designIntent.approved ? "approved" : "draft"})\n\n${designIntent.text}`,
  decisions: ({ decisions }) => renderDecisions(decisions),
  currentState: ({ currentState }) => `# ${TITLES.currentState}\n\n${currentState}`,
  openQuestions: ({ openQuestions }) => `# ${TITLES.openQuestions}\n\n${openQuestions}`,
  nextStep: ({ nextStep }) => `# ${TITLES.nextStep}\n\n${nextStep}`,
  relevantSkills: ({ relevantSkills }) => `# ${TITLES.relevantSkills}\n\n${relevantSkills.map((skill) => `- ${skill.id}: ${skill.reason}`).join("\n")}`,
  references: ({ references }) => `# ${TITLES.references}\n\n${references.map((reference) => `- ${reference}`).join("\n")}`,
  workingNotes: ({ workingNotes }) => `# ${TITLES.workingNotes}\n\n${workingNotes}`,
} satisfies { readonly [Section in CheckpointSection]: (checkpoint: ConversationCheckpoint) => string };

const renderSections = (checkpoint: ConversationCheckpoint, sections: readonly CheckpointSection[]): string => sections.map((section) => SECTION_RENDERERS[section](checkpoint)).join("\n\n");
const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");
const formatBytes = (bytes: number): string => bytes.toLocaleString("en-US");

/** A part is measured on its own sections, so a heading quoted inside the design intent never moves the boundary
 *  between the parts, and with the Relevant skills heading always rendered, so its size does not depend on who reads
 *  it (PI-AGENT-161). */
function partBytes(checkpoint: ConversationCheckpoint, part: CheckpointPart): number {
  return byteLength(renderSections(checkpoint, CHECKPOINT_PARTS[part]));
}

/** The rendered size of both parts against their limits, which each save and each overview reports (PI-AGENT-161). */
export function describeCheckpointSize(checkpoint: ConversationCheckpoint): string {
  return `Working state ${formatBytes(partBytes(checkpoint, "working"))} of ${formatBytes(LIMITS.working)} bytes; intent and decisions ${formatBytes(partBytes(checkpoint, "intent"))} of ${formatBytes(LIMITS.intent)} bytes.`;
}

function olderDecisionsLine(count: number): string {
  return `${count === 1 ? "1 older decision is" : `${count} older decisions are`} not shown. Read them with \`checkpoint_read({ "section": "decisions", "offset": 0 })\`, then repeat with each returned nextOffset until it is null.`;
}

/** Every decision when they fit `budget` bytes; otherwise one line that counts the older decisions and names how to
 *  page them, then the newest decisions that fit (PI-AGENT-162). The count line can be longer than a few short
 *  decisions, so the result is never longer than every decision whole. */
function renderNewestDecisions(entries: readonly string[], budget: number): string {
  const heading = `# ${TITLES.decisions}`;
  const all = `${heading}\n\n${entries.join("\n\n")}`;
  if (entries.length === 0 || byteLength(all) <= budget) return all;
  // The count line is measured at its widest, so the decisions it admits stay within the budget.
  let used = byteLength(heading) + 2 + byteLength(olderDecisionsLine(entries.length));
  const shown: string[] = [];
  for (const entry of entries.toReversed()) {
    const bytes = 2 + byteLength(entry);
    if (used + bytes > budget) break;
    used += bytes;
    shown.push(entry);
  }
  const newest = [heading, olderDecisionsLine(entries.length - shown.length), ...shown].join("\n\n");
  return byteLength(newest) < byteLength(all) ? newest : all;
}

/** A section of the working part, which a capped overview can replace with a pointer that reads it alone. */
type WorkingSection = typeof CHECKPOINT_PARTS.working[number];

/** A size and read pointer in place of a working section, never a partial section. Working notes page. */
function sectionPointer(checkpoint: ConversationCheckpoint, section: WorkingSection): string {
  const heading = `# ${TITLES[section]}\n\n`;
  const bytes = byteLength(SECTION_RENDERERS[section](checkpoint)) - byteLength(heading);
  const read = section === "workingNotes"
    ? '`checkpoint_read({ "section": "workingNotes", "offset": 0 })`, then repeat with each returned nextOffset until it is null'
    : `\`checkpoint_read({ "section": "${section}" })\``;
  return `${heading}${TITLES[section]} is too large to include (${bytes} bytes). Read it with ${read}. The stored checkpoint is unchanged.`;
}

/** An empty Relevant skills section renders only for a reader that can load skills. */
const shownTo = (checkpoint: ConversationCheckpoint, has: CapabilityCheck) => (section: CheckpointSection): boolean =>
  section !== "relevantSkills" || has("skill") || checkpoint.relevantSkills.length > 0;

/** Renders the agent's own checkpoint for it, with the capabilities `has`, within `maxBytes` when the reader's output
 *  has a cap. The design intent is always whole; the decisions show the newest that fit the intent limit and name how
 *  to read the older ones (ARCH-CONTEXT-027). While the shown working state is over its limit, or the rendering would
 *  not fit `maxBytes`, working sections become size and read pointers, largest first, each only when its pointer is
 *  shorter. */
export function renderConversationCheckpoint(checkpoint: ConversationCheckpoint, has: CapabilityCheck, maxBytes = Number.POSITIVE_INFINITY): string {
  const designIntent = SECTION_RENDERERS.designIntent(checkpoint);
  const entries = checkpoint.decisions.map(renderDecision);
  const leastIntentBytes = byteLength(designIntent) + 2 + byteLength(renderNewestDecisions(entries, 0));
  const sections = CHECKPOINT_PARTS.working.filter(shownTo(checkpoint, has)).map((section) => ({ section, text: SECTION_RENDERERS[section](checkpoint) }));
  let workingBytes = byteLength(sections.map(({ text }) => text).join("\n\n"));
  for (const entry of sections.toSorted((a, b) => byteLength(b.text) - byteLength(a.text))) {
    if (workingBytes <= LIMITS.working && leastIntentBytes + 2 + workingBytes <= maxBytes) break;
    const pointer = sectionPointer(checkpoint, entry.section);
    if (byteLength(pointer) >= byteLength(entry.text)) continue;
    workingBytes -= byteLength(entry.text) - byteLength(pointer);
    entry.text = pointer;
  }
  const working = sections.map(({ text }) => text).join("\n\n");
  const decisionsBudget = Math.min(LIMITS.intent, maxBytes - byteLength(working) - 2) - byteLength(designIntent) - 2;
  return [designIntent, renderNewestDecisions(entries, decisionsBudget), working].join("\n\n");
}

/** Renders every section whole for a reader whose checkpoint tools reach another conversation, such as the agent
 *  that continues an earlier workflow attempt. It cannot page this checkpoint, so nothing points to `checkpoint_read`. */
export function renderWholeConversationCheckpoint(checkpoint: ConversationCheckpoint, has: CapabilityCheck): string {
  return renderSections(checkpoint, CHECKPOINT_SECTIONS.filter(shownTo(checkpoint, has)));
}

/** Refuses a write that grows `part` and leaves it over that part's limit (ARCH-SESSIONS-008). A part that
 *  is already over its limit, such as a fork or decisions that outgrew the intent limit,
 *  accepts every write that does not grow it, and the other part stays writable. The bytes to cut are the smallest cut
 *  that lets the write succeed. */
function refuseGrowthOverLimit(before: ConversationCheckpoint, checkpoint: ConversationCheckpoint, part: CheckpointPart): void {
  const bytes = partBytes(checkpoint, part);
  if (bytes <= LIMITS[part]) return;
  const savedBytes = partBytes(before, part);
  if (bytes <= savedBytes) return;
  const growth = bytes - savedBytes;
  const excess = bytes - LIMITS[part];
  const reason = savedBytes > LIMITS[part] ? " The saved total is already over the limit, so it cannot grow." : "";
  const amount = (n: number) => `${formatBytes(n)} byte${n === 1 ? "" : "s"}`;
  const sizes = CHECKPOINT_PARTS[part]
    .map((candidate) => ({ section: candidate, bytes: byteLength(SECTION_RENDERERS[candidate](checkpoint)) }))
    .toSorted((a, b) => b.bytes - a.bytes)
    .map((size) => `${size.section} ${formatBytes(size.bytes)}`)
    .join(", ");
  const [name, sections, advice] = part === "intent"
    ? ["Intent and decisions", "the design intent and decisions", "Remove decisions that no longer apply with checkpoint_replace or shorten the design intent by removing obsolete material."]
    : ["Working state", "the working state", "Shorten the largest sections, then call checkpoint_save again with every field."];
  throw new Error(`${name} would be ${amount(bytes)}, ${amount(excess)} over the limit of ${amount(LIMITS[part])}. This write adds ${amount(growth)}.${reason} Cut at least ${amount(Math.min(excess, growth))} from this write. Sections of ${sections}, largest first: ${sizes}. ${advice} Nothing was changed.`);
}

export interface ConversationCheckpointOwner {
  read(): Promise<ConversationCheckpoint | undefined>;
  save(input: CheckpointSave): Promise<ConversationCheckpoint>;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the section value of the checkpoint tool's model input, which `replace` decodes with the checkpoint schema
  replace(section: ReplaceableSection, value: unknown): Promise<ConversationCheckpoint>;
  decide(decision: CheckpointDecision): Promise<ConversationCheckpoint>;
}

/** Binds writes to one owning conversation. Tools accept no session or conversation target. Each write validates the
 * complete resulting checkpoint and publishes one version. A save or a replacement that grows a part over that part's
 * limit is refused whole without publishing it; a save never approves a design intent, and a child,
 * which inherits its design intent from its launch, saves none; a decision append is never refused for size. A decision replacement takes only `{remove: [ids]}`
 * and removes all copies of each decision or fails without saving if any id is unknown. */
export function createConversationCheckpointOwner(reader: AsyncEventReadSurface, writer: SessionFactWriter, owner: DurableOwner, conversationId: string, role: CheckpointRole = "root"): ConversationCheckpointOwner {
  const read = () => readConversationCheckpoint(reader, owner, conversationId);
  const decode = Schema.decodeUnknownSync(ConversationCheckpointSchema, { onExcessProperty: "error" });
  const publish = async (checkpoint: ConversationCheckpoint): Promise<ConversationCheckpoint> => {
    const stored = await writer.record({ type: "conversation.checkpoint.updated", version: 1, actor: "flywheel", payload: { conversationId, checkpoint } });
    if (!stored) throw new Error("The checkpoint writer is unavailable. Nothing was changed.");
    return checkpoint;
  };
  return {
    read,
    async save({ designIntent, ...working }) {
      if (role === "child" && designIntent !== null) throw new Error("designIntent must be null: your design intent comes from your launch. Nothing was changed. Call checkpoint_save again with every field.");
      const current = await read() ?? emptyConversationCheckpoint();
      const checkpoint = decode({ ...current, ...working, designIntent: designIntent === null || designIntent === current.designIntent.text ? current.designIntent : storedDesignIntent(designIntent) });
      refuseGrowthOverLimit(current, checkpoint, "working");
      refuseGrowthOverLimit(current, checkpoint, "intent");
      return publish(checkpoint);
    },
    async replace(section, value) {
      const current = await read() ?? emptyConversationCheckpoint();
      if (section === "decisions") {
        const { remove } = Schema.decodeUnknownSync(DecisionRemovalSchema, { onExcessProperty: "error" })(value);
        return publish(decode({ ...current, decisions: remainingDecisions(current.decisions, remove) }));
      }
      const checkpoint = decode({ ...current, designIntent: storedDesignIntent(value) });
      refuseGrowthOverLimit(current, checkpoint, "intent");
      return publish(checkpoint);
    },
    async decide(decision) {
      const checkpoint = await read() ?? emptyConversationCheckpoint();
      return publish(decode({ ...checkpoint, decisions: [...checkpoint.decisions, decision] }));
    },
  };
}
