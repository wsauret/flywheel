import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import {
  RuntimeModelAssignmentRowSchema,
  RuntimeModelOptionRowSchema,
} from "../../../../src/protocol/auth/model-assignment-protocol-schemas.js";
import { FrontendMutationSchema, RuntimeChatDefaultSchema } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js";

const slot = { kind: "role" as const, roleId: "reviewer" };

describe("model assignment protocol schemas", () => {
  it("preserves role-scoped effort and speed across the wire boundary", () => {
    const mutation = {
      type: "model.save_effort" as const,
      scope: { kind: "defaults" as const },
      slot,
      model: "gpt-6-luna",
      effort: "high" as const,
      speed: "standard" as const,
      expected: { kind: "value" as const, value: { model: "gpt-6-astra", effort: null, speed: "fast" as const } },
    };

    const decode = Schema.decodeUnknownSync(FrontendMutationSchema);
    expect(decode(Schema.encodeUnknownSync(FrontendMutationSchema)(mutation))).toEqual(mutation);
    const { model: _model, effort: _effort, ...speedAlone } = mutation;
    expect(decode(JSON.parse(JSON.stringify(speedAlone)))).toEqual(speedAlone);
    expect(() => decode({ ...mutation, type: "model.remember_effort" })).toThrow();
  });

  it("preserves role-default state across the wire boundary", () => {
    const assignment = {
      slot,
      label: "Reviewer",
      model: "gpt-6-luna",
      effort: "xhigh" as const,
      speed: "fast" as const,
      runsFast: true as const,
      modelSource: "explicit" as const,
      matchesInheritedPair: false,
      savedModel: "lost-model",
      configured: { kind: "value" as const, value: { model: "lost-model", effort: "xhigh" as const } },
    };
    const option = {
      slot,
      model: "gpt-6-luna",
      label: "gpt-6-luna",
      selectable: true,
      efforts: ["low", "medium", "high"] as const,
      effort: "high" as const,
      speed: "fast" as const,
      fast: { description: "2x speed, increased usage", cost: { input: 4, output: 20, cacheRead: 0.4 } },
      cost: { input: 2, output: 10, cacheRead: 0.2 },
      roleDefault: true,
      fastProviders: [{ name: "ChatGPT Subscription", shortName: "ChatGPT", serving: true }],
      providers: [{ name: "ChatGPT Subscription", shortName: "ChatGPT", serving: false }, { name: "OpenAI API Key", shortName: "OpenAI", serving: true }],
    };

    const decodeAssignment = Schema.decodeUnknownSync(RuntimeModelAssignmentRowSchema);
    expect(decodeAssignment(JSON.parse(JSON.stringify(assignment)))).toEqual(assignment);
    const { effort: _effort, ...withoutEffort } = assignment;
    expect(decodeAssignment(withoutEffort)).toEqual(withoutEffort);
    const chatDefault = { kind: "model" as const, model: "plain" };
    expect(Schema.decodeUnknownSync(RuntimeChatDefaultSchema)(chatDefault)).toEqual(chatDefault);
    expect(Schema.decodeUnknownSync(RuntimeModelOptionRowSchema)(JSON.parse(JSON.stringify(option)))).toEqual(option);
  });
});
