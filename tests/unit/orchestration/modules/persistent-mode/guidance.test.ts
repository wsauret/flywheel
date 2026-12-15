import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Schema } from "effect";
import { turnReminders } from "../../../../../src/orchestration/agent-runtime/request/prompt/turn-reminders.js";
import { persistentGuidance, persistentReminder } from "../../../../../src/orchestration/modules/persistent-mode/guidance.js";

// Replacement ledger: keep only the concrete and open-goal paragraph, with no edits.
// Flywheel supplies the mode decision, verification rule and scope limit around it.
const modelsPath = "inspiration/codex/codex-rs/models-manager/models.json";
const goalParagraph = (text: string) => text.split("\n\n").find((part) => part.startsWith("If the user specifies"));
const sourceModel = Schema.Struct({
  slug: Schema.Literal("gpt-6.3-astra"),
  model_messages: Schema.Struct({ persistent_instructions: Schema.String }),
});

describe("Persistent guidance", () => {
  it("routes only Auto by task and leaves Off to ordinary completion", () => {
    const auto = persistentGuidance("auto") ?? "";
    expect(auto).toContain("requirements interact");
    expect(auto).toContain("another route remains");
    expect(auto).toContain("sustained monitoring");
    expect(auto).toContain("material weakness");
    expect(auto).toContain("specific gap in a normal progress update");
    expect(auto).toContain("routine verified edits and questions");
    expect(persistentGuidance("on")).toContain("Always apply the deeper check");
    expect(persistentGuidance("on")).not.toContain("progress update");
    expect(persistentGuidance("off")).toBeUndefined();
  });

  it("limits the stopping-rule override to deeper work and preserves both source passages", () => {
    const source = readFileSync("src/infra/definitions/agent-assets/system-prompt.md", "utf8");
    const verification = source.match(/Before you finish, check each requirement[^.]+\./)?.[0];
    if (!verification) throw new Error("Missing verification sentence in the system prompt");
    for (const mode of ["auto", "on"] as const) {
      const text = persistentGuidance(mode) ?? "";
      expect(text).toContain("For deeper work only, this check overrides");
      expect(text).toContain("within the authorized scope");
      expect(text.split("\n\n")).toContain(verification);
      expect(createHash("sha256").update(goalParagraph(text) ?? "").digest("hex")).toBe("77b428508d1aa6db5a369ac49dc2013872a0d1b38847ec9a97f129397c8ab7dd");
      const child = persistentGuidance(mode, "agent") ?? "";
      expect(goalParagraph(child)).toBe(goalParagraph(text));
      expect(child).not.toContain("progress update");
      expect(child).toContain("assignment");
      expect(child).toContain("budget");
      expect(child).toContain("handoff");
      expect(child).toContain("parent");
      expect(child).not.toContain(verification);
    }
  });

  it.skipIf(!existsSync(modelsPath))("matches the upstream paragraph in the current model catalog", () => {
    const catalog = Schema.decodeUnknownSync(Schema.Struct({ models: Schema.Array(Schema.Unknown) }))(JSON.parse(readFileSync(modelsPath, "utf8")));
    const model = catalog.models.find(Schema.is(sourceModel));
    const paragraph = goalParagraph(model?.model_messages.persistent_instructions ?? "");
    expect(paragraph).toBeDefined();
    expect(goalParagraph(persistentGuidance("on") ?? "")).toBe(paragraph);
  });

  it("refers to the current instructions every third person turn and restores ordinary completion on exit", () => {
    const person = { kind: "user", origin: "human", content: "continue" } as const;
    const mode = { id: "persistent", holds: true, ...persistentReminder };
    const opening = turnReminders([person], [mode], () => false);
    const history = [person, ...opening, person, person];
    expect(turnReminders(history, [mode], () => false)).toHaveLength(0);
    const third = [...history, person];
    const repeated = turnReminders(third, [mode], () => false);
    for (const statement of [opening, repeated]) {
      expect(statement[0]?.content).toContain("Use the current Persistent instructions");
      expect(statement[0]?.content).toContain("both Auto and On");
      expect(statement[0]?.content).not.toContain("mode is on");
    }
    const ended = turnReminders(third, [{ ...mode, holds: false }], () => false);
    expect(ended[0]?.content).toContain("ordinary completion");
  });
});
