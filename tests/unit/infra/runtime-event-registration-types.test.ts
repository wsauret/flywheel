import { expect, expectTypeOf, test } from "bun:test";
import type { RuntimeEventProjectorDecisions } from "../../../src/infra/substrate/output/projector/runtime-event-projector.js";
import { mapRuntimeEventToSessionRuntimeFacts } from "../../../src/infra/substrate/runtime-facts/runtime-fact-mapper.js";

type SyntheticRuntimeEventType = "model.assistant_message.recorded" | "tool.result.recorded";

expectTypeOf<{ "model.assistant_message.recorded": null }>()
  .not.toExtend<RuntimeEventProjectorDecisions<SyntheticRuntimeEventType>>();

test("tool result availability has no durable fact mapping", () => {
  expect(mapRuntimeEventToSessionRuntimeFacts({
    type: "tool.result.available",
    data: {
      tool_use_id: "tool_1",
      content: [{ type: "text", text: "final" }],
      outcome: "ok",
    },
  })).toEqual([]);
});
