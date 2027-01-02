import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Schema } from "effect";
import { renderSessionNotesAutoCompactFallback, renderSessionNotesGuidance } from "../../../../src/infra/definitions/agent-assets/session-notes.js";
import { createRecallTool } from "../../../../src/orchestration/agent-runtime/tools/sessions/recall.js";
import { promptCapabilities } from "../../../helpers/prompt-capabilities.js";

const TOKEN_BUDGET_KEYS = ["guidance_message", "auto_compact_fallback_prompt"] as const;
const CODEX_MODELS = resolve("inspiration/codex/codex-rs/models-manager/models.json");

interface ReplacementLedger {
  guidance_message: readonly (readonly [string, string])[]
  auto_compact_fallback_prompt: readonly (readonly [string, string])[]
}

const TokenBudgetFixtureSchema = Schema.Struct({
  guidance_message: Schema.String,
  auto_compact_fallback_prompt: Schema.String,
});
const ModelsSchema = Schema.Struct({
  models: Schema.Array(Schema.Unknown),
});
const ModelSchema = Schema.Struct({
  model_messages: Schema.Struct({ token_budget: TokenBudgetFixtureSchema }),
});

const REPLACEMENTS = {
  guidance_message: [
    ["use `notes` to maintain a concise checkpoint of the goal, decisions, progress, learnings and next steps.", "keep your working context across compaction with the checkpoint tools. {checkpoint_origin_guidance} The design intent with the user's decisions is limited to 16,384 UTF-8 bytes of the text you read, and the working state to 16,384; each save reports the size of both. When a write is refused, curate the part it names. {design_intent_guidance} Write working state, such as the current state, the next step, references, and working notes, only in the save round that the runtime asks for before a compaction, not while you work."],
    [" Include the window ID and item ID for every relevant user request you are currently solving as well as important actions/tool calls.", ""],
    [" You can use `history` tool to look up details with the references later.", ""],
    [" Note that every non-assistant item, such as user, developer, tool response, has an item id `[id: ...]` that is immediately after its item content.", ""],
    ["Relative note paths belong to the current thread; absolute paths may read other threads' notes, but writes are limited to the current thread.", "Use only the scoped checkpoint tools, not Markdown files or ordinary project file tools."],
    ["It is a good idea to take incremental notes while you work so that you do not miss any important info. ", ""],
    ["You can also use `get_context_remaining` tool to find the remaining token budget for better planning.", "Compaction starts a fresh context without a generated summary; prior conversation messages are not carried into it."],
    ["Once the token budget is exhausted, you will lose access to the current window and continue in a fresh context window and you can only recover through `notes` and `history` tools.", "After a reset, recover details from the checkpoint{recall_recovery_source}."],
    [" So be careful not to over-run the context window without any documentation.", ""],
    ["\n\nIf Previous context window id is present in `<context_window>`, it means a context reset occurred and this is a new window. After a reset, read the checkpoint and use the read-only `history` tool to recover any missing details. When a window ID and item ID are known, prefer `read_item` directly; when they are missing or uncertain, use `list_items`, or `search_contents` to locate the item first.", ""],
    ["Treat notes and history as internal bookkeeping. Do not mention them in user-facing messages.", "Do not mention the checkpoint{recall_bookkeeping} in user-facing messages."],
  ],
  auto_compact_fallback_prompt: [
    ["The next window will not automatically include this conversation.", "Compaction starts a fresh context without a generated summary; prior conversation messages are not carried into it."],
    ["Make exactly one write or append call to `notes` now", "{design_intent_state} Save the checkpoint now: call `checkpoint_save` once, with every field"],
    [" with the goal, decisions, progress, learnings, next steps, and the window ID and item ID of every relevant user request still being solved, as well as important actions/tool calls for future reference.", ". Save a concise handoff. In Current state, record the task, what is complete, and what remains. Use Open questions for unresolved questions and Next step for the next action. In Working notes, record what you tried, what happened, and why you dropped an approach, when relevant. Leave enough detail to resume. {skill_checkpoint_guidance} {design_intent_save_guidance}"],
    ["Note that every non-assistant item, such as user, developer, tool response, has an item id `[id: ...]` that is immediately after its item content.", "{recall_save_guidance}"],
    ["After the notes result returns, call `functions.new_context`; do not use any tools other than `notes` and `functions.new_context`.", "After saving, continue in the next context; do not use other tools in this exhausted context."],
    [" to save a concise checkpoint", ""],
  ],
} satisfies ReplacementLedger;

function applyLedger(source: string, ledger: readonly (readonly [string, string])[]): string {
  return ledger.reduce((text, [from, to]) => {
    expect(text.split(from)).toHaveLength(2);
    return text.replace(from, to);
  }, source);
}

/** The text that each placeholder renders for a reader with every capability: the exact words for a short
 *  fragment, the first and last words for a long one. Both ends are fixed, so text added to a template next to
 *  a placeholder cannot hide inside the placeholder's match. */
const PLACEHOLDER_TEXT = new Map([
  ["skill_checkpoint_guidance", 'The working state includes a short "Relevant skills" section .+? Do not copy skill bodies into the checkpoint\\.'],
  ["checkpoint_origin_guidance", ""],
  ["design_intent_guidance", 'Keep a clearly labeled "Design intent" section .+? do not reconstruct it from memory\\.'],
  ["design_intent_state", "No design intent is saved\\."],
  ["design_intent_save_guidance", "Design intent: the user's request in their own words .+? the exact design intent you revise drafts against\\."],
  ["recall_save_guidance", "In References, save the durable entry IDs you already know for active user requests and useful evidence\\. .+? next to the outcome in Working notes\\."],
  ["recall_recovery_source", ", and durable conversation recall"],
  ["recall_bookkeeping", " or recall"],
]);

/** Matches a rendered prompt against its adapted template: literal text byte for byte, and each `{placeholder}` as its
 *  `PLACEHOLDER_TEXT`. A placeholder that renders nothing drops with the space before it, as the renderer collapses it. */
function templatePattern(template: string): RegExp {
  const parts = template.replace(/ \{([a-z_]+)\}/g, (match, name: string) => PLACEHOLDER_TEXT.get(name) === "" ? "" : match).split(/\{([a-z_]+)\}/).map((part, index) => {
    if (index % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const text = PLACEHOLDER_TEXT.get(part);
    if (text === undefined) throw new Error(`no expected text for placeholder {${part}}`);
    return `(?:${text})`;
  });
  return new RegExp(`^${parts.join("")}$`, "s");
}

describe("session notes prompt adaptations", () => {
  // Working state is written only in the save round, so its notice alone states what that state holds; the standing
  // guidance keeps the design intent, which a root writes at approval points too.
  it("states the working state's skill and action records only in the save round, and the design intent in both, even without recall", () => {
    const input = { has: promptCapabilities([{ name: "skill" }]), role: "root" as const };
    const guidance = renderSessionNotesGuidance(input);
    const save = renderSessionNotesAutoCompactFallback({ ...input, savedDesignIntent: "none" });
    expect(guidance).not.toContain("recall");
    expect(guidance).not.toContain('"Relevant skills"');
    expect(guidance).not.toContain("record what you tried");
    expect(save).not.toMatch(/recall|durable entry IDs|distinctive search words/);
    expect(save).toContain("In Current state, record the task, what is complete, and what remains.");
    expect(save).toContain("Use Open questions for unresolved questions and Next step for the next action.");
    expect(save).toContain("In Working notes, record what you tried, what happened, and why you dropped an approach, when relevant.");
    expect(save).toContain('a short "Relevant skills" section');
    expect(save).toContain("exact IDs of loaded skills that still apply");
    expect(save).toContain("one short reason each remains relevant");
    expect(save).toContain("Remove skills for completed phases");
    expect(save).toContain("Do not copy skill bodies into the checkpoint");
    for (const rendered of [guidance, save]) {
      expect(rendered).toContain("each rejected alternative with its reason");
      expect(rendered).toContain("Keep what still applies, including rejected alternatives and replaced decisions");
      expect(rendered).toContain("Never shorten what still applies just to save space");
    }
    expect(save).toContain("call `checkpoint_save` once, with every field");
    expect(save).toContain("It is a draft; only the user approves it.");
    expect(save).toContain("No design intent is saved.");
    expect(renderSessionNotesAutoCompactFallback({ ...input, savedDesignIntent: "draft" })).toContain("A draft design intent is saved; null keeps it.");
    expect(renderSessionNotesAutoCompactFallback({ ...input, savedDesignIntent: "approved" })).toContain("An approved design intent is saved; null keeps it and its approval.");
    expect(guidance).toContain('Keep a clearly labeled "Design intent" section and keep it first');
    expect(guidance).toContain("When the task changes, remove intent and decisions that no longer apply");
    expect(guidance).toContain("Write it when you ask the user to approve a design, mark it approved when the user approves it or tells you to go ahead, and write it again when the user changes it");
    expect(guidance).toContain("Write a draft, and the changes that discussion, inspection, and experiments make to the understood intent, only in the save round before a compaction.");
    expect(guidance).toContain("this section is the exact design intent you revise drafts against");
  });

  it("names no skill bookkeeping for an agent that cannot load skills, and keeps the design intent", () => {
    const input = { has: promptCapabilities([{ name: "recall" }]), role: "root" as const };
    for (const rendered of [
      renderSessionNotesGuidance(input),
      renderSessionNotesAutoCompactFallback({ ...input, savedDesignIntent: "none" }),
    ]) {
      expect(rendered).not.toContain('"Relevant skills" section');
      expect(rendered).not.toContain("with the `skill` tool");
      expect(rendered).toMatch(/Keep a clearly labeled "Design intent" section|Design intent: the user's request/);
      expect(rendered).not.toMatch(/ {2}| \n/);
    }
  });

  it("asks every agent for working state only in the save round, and gives the design intent only to a root conversation", () => {
    const root = renderSessionNotesGuidance({ has: promptCapabilities([{ name: "recall" }, { name: "skill" }]), role: "root" });
    const childInput = { has: promptCapabilities([{ name: "skill" }]), role: "child" as const };
    const child = renderSessionNotesGuidance(childInput);
    for (const guidance of [root, child]) {
      expect(guidance).toContain("only in the save round that the runtime asks for before a compaction, not while you work");
      expect(guidance).not.toMatch(/incremental|keep your conversation's checkpoint current/i);
      expect(guidance).toContain("The design intent with the user's decisions is limited to 16,384 UTF-8 bytes of the text you read, and the working state to 16,384");
      expect(guidance).not.toContain('"Relevant skills"');
      expect(guidance).not.toContain("durable entry IDs");
      expect(guidance).not.toMatch(/ {2}| \n/);
    }
    expect(root).toContain('Keep a clearly labeled "Design intent" section and keep it first');
    expect(root).toContain("After a reset, recover details from the checkpoint, and durable conversation recall.");
    expect(root).not.toContain("Your own checkpoint starts empty");
    expect(child).not.toContain("Design intent");
    expect(child).toContain("Your own checkpoint starts empty and holds only what you write in a save round; a fresh context opens with it when it holds content.");
    expect(child).toContain("After a reset, recover details from the checkpoint.");
    expect(child).not.toContain("recall");

    const childSave = renderSessionNotesAutoCompactFallback({ ...childInput, savedDesignIntent: "none" });
    expect(childSave).not.toMatch(/Design intent|design intent is saved/);
    expect(childSave).toContain("Send null as the design intent: yours comes from your launch.");
    expect(childSave).not.toMatch(/recall|durable entry IDs|distinctive search words/);
    expect(childSave).toContain("In Current state, record the task, what is complete, and what remains.");
    expect(childSave).toContain("In Working notes, record what you tried, what happened, and why you dropped an approach, when relevant.");
    expect(childSave).toContain("Leave enough detail to resume.");
    expect(childSave).toContain('a short "Relevant skills" section');
  });

  it.skipIf(!existsSync(CODEX_MODELS))("matches the Codex token-budget strings with only the approved substitutions", () => {
    const parsed: unknown = JSON.parse(readFileSync(CODEX_MODELS, "utf8"));
    const source = Schema.decodeUnknownSync(ModelsSchema)(parsed);
    const firstModel = Schema.decodeUnknownSync(ModelSchema)(source.models[0]);
    const tokenBudget = firstModel.model_messages.token_budget;
    const input = { has: promptCapabilities([{ name: "recall" }, { name: "skill" }]), role: "root" as const };
    const rendered = {
      guidance_message: renderSessionNotesGuidance(input),
      auto_compact_fallback_prompt: renderSessionNotesAutoCompactFallback({ ...input, savedDesignIntent: "none" }),
    };

    for (const key of TOKEN_BUDGET_KEYS) {
      const expected = applyLedger(tokenBudget[key], REPLACEMENTS[key]);
      expect(rendered[key]).toMatch(templatePattern(expected));
    }
  });

  it("asks a root with recall to save known IDs or search words without looking them up", () => {
    const input = { has: promptCapabilities([{ name: "recall" }, { name: "skill" }]), role: "root" as const };
    const guidance = renderSessionNotesGuidance(input);
    const fallback = renderSessionNotesAutoCompactFallback({ ...input, savedDesignIntent: "none" });

    expect(guidance).toContain("with the checkpoint tools");
    expect(fallback).toContain("`checkpoint_save`");
    for (const rendered of [guidance, fallback]) {
      expect(rendered).not.toMatch(/`notes`|history tool|get_context_remaining|new_context|before you answer about earlier work/i);
    }
    expect(fallback).toContain("In References, save the durable entry IDs you already know for active user requests and useful evidence.");
    expect(fallback).toContain("Do not guess IDs or search during this save.");
    expect(fallback).toContain("For important details without a known ID, put distinctive search words next to the outcome in Working notes.");
    expect(guidance).not.toContain("Recent session notes");
  });

  it("puts the policy for checking historical evidence in the recall tool description", () => {
    const { description, inputSchema } = createRecallTool(async () => ({ hits: [] }));
    expect(description).toContain("Use it before you redo work.");
    expect(description).toContain("Before you answer about earlier work, check the original evidence.");
    expect(description).toContain("If it is not already in context, read a known entry directly with expand or search for it.");
    expect(description).toContain("Check for later corrections. Distinguish attempted actions from confirmed results.");
    expect(description).toContain("Search before you say that you cannot find a historical fact.");
    expect(description).toContain("Current-state questions and routine resumption do not require a search.");
    expect(inputSchema).toMatchObject({
      properties: { conversation: { description: expect.stringContaining("For expand or from after a project search, use the session ID shown on the hit.") } },
    });
  });
});
