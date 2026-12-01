import { describe, expect, test } from "bun:test";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { chatCompletionsTarget, toChatCompletionsMessages } from "../../../../../src/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions-messages.js";
import { createImageIds, createServedImages, type ServedImages } from "../../../../../src/orchestration/agent-runtime/llm/image-ids.js";

const TARGET = chatCompletionsTarget("openrouter", "vision-model");
const IMAGE = { type: "image" as const, mediaType: "image/png", data: "AAAA" };
const IMAGE_ID = "img-709e80c88487";

function attachments(count: number): ConversationMessage[] {
  return Array.from({ length: count }, (_, index): ConversationMessage => ({
    kind: "user", content: [{ type: "text", text: `look ${index}` }, { type: "image", mediaType: "image/png", data: btoa(`image ${index}`) }],
  }));
}

function serve(served: ServedImages, history: ConversationMessage[], supportsImages = true): void {
  toChatCompletionsMessages(history, supportsImages, TARGET, undefined, served.request());
}

describe("served image ids", () => {
  test("a request hashes only the images that are new since the last request, whatever the length of the history", () => {
    let digests = 0;
    const ids = createImageIds((data) => { digests += 1; return new Bun.CryptoHasher("sha256").update(data).digest("hex"); });
    const served = createServedImages(ids);
    const history = attachments(40);
    serve(served, history);
    expect(digests).toBe(40);
    for (let request = 1; request <= 5; request += 1) {
      history.push(...attachments(1));
      digests = 0;
      serve(served, history);
      expect(digests).toBe(1);
    }
  });

  test("an id resolves only against the images that the last request sent", () => {
    const served = createServedImages();
    const call: ConversationMessage = { kind: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }] };
    const result: ConversationMessage = { kind: "toolResult", toolUseId: "call-1", content: [IMAGE] };
    serve(served, [{ kind: "user", content: "read it" }, call, result]);
    expect(served.resolve(IMAGE_ID)).toBe(IMAGE);
    serve(served, attachments(1));
    expect(served.resolve(IMAGE_ID)).toBeUndefined();
  });

  test("an image that the request withholds does not resolve: a model without image input, or a tool result that pairing drops", () => {
    const served = createServedImages();
    serve(served, [{ kind: "user", content: [{ type: "text", text: "look" }, IMAGE] }], false);
    expect(served.resolve(IMAGE_ID)).toBeUndefined();
    serve(served, [{ kind: "user", content: "look" }, { kind: "toolResult", toolUseId: "orphan", content: [IMAGE] }]);
    expect(served.resolve(IMAGE_ID)).toBeUndefined();
  });
});
