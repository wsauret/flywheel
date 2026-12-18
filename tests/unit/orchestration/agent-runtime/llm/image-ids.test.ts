import { describe, expect, test } from "bun:test";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { maskToolResultsById } from "../../../../../src/orchestration/agent-runtime/compaction/stale-tool-result-masker.js";
import { chatCompletionsTarget, toChatCompletionsMessages } from "../../../../../src/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions-messages.js";
import { createImageIds, createServedImages, type ServedImages } from "../../../../../src/orchestration/agent-runtime/llm/image-ids.js";
import { resolveForwardedImages } from "../../../../../src/orchestration/agent-runtime/tools/read/forwarded-images.js";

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

  test("parallel calls share one history lookup for a masked tool image and none for a sent image", async () => {
    const call: ConversationMessage = { kind: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }] };
    const result: ConversationMessage = { kind: "toolResult", toolUseId: "call-1", content: [IMAGE] };
    const messages: ConversationMessage[] = [{ kind: "user", content: "read it" }, call, result];
    const served = createServedImages();
    let reads = 0;
    const readImages = async () => { reads++; return [IMAGE]; };
    toChatCompletionsMessages(messages, true, TARGET, undefined, served.request(readImages));
    expect(served.resolve(IMAGE_ID)).toBe(IMAGE);
    toChatCompletionsMessages(maskToolResultsById(messages, ["call-1"]), true, TARGET, undefined, served.request(readImages));
    expect(reads).toBe(0);
    const context = { servedImages: served, executionCwd: "/scratch" };
    const send = () => resolveForwardedImages([IMAGE_ID], context);
    const expected = { ok: true, attachments: [{ marker: "[Image #1]", mediaType: IMAGE.mediaType, data: IMAGE.data }] } as const;
    expect(await Promise.all([send(), send()])).toEqual([expected, expected]);
    expect(reads).toBe(1);
    expect(await resolveForwardedImages(["img-ffffffffffff"], context)).toMatchObject({
      ok: false, error: expect.stringContaining("No image with id img-ffffffffffff is in your conversation"),
    });
    expect(reads).toBe(1);
    // The next request has no history reader and drops the result without its call.
    serve(served, [...attachments(1), result]);
    expect(served.resolve(IMAGE_ID)).toBeUndefined();
  });

  test("images pooled from parallel results name their sources, and an image without a source keeps the bare label", () => {
    const left = { ...IMAGE, source: "shots/left.png" };
    const right = { type: "image" as const, mediaType: "image/png", data: btoa("right"), source: "shots/right.png" };
    const history: ConversationMessage[] = [
      { kind: "user", content: "compare them" },
      { kind: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }, { type: "tool_use", id: "call-2", name: "read", input: {} }, { type: "tool_use", id: "call-3", name: "mcp", input: {} }] },
      { kind: "toolResult", toolUseId: "call-1", content: [left] },
      { kind: "toolResult", toolUseId: "call-2", content: [right] },
      { kind: "toolResult", toolUseId: "call-3", content: [IMAGE] },
    ];
    for (const labelImage of [undefined, createServedImages().request()]) {
      const pooled = toChatCompletionsMessages(history, true, TARGET, undefined, labelImage).at(-1);
      const labels = Array.isArray(pooled?.content) ? pooled.content.flatMap((part) => part.type === "text" ? [part.text] : []) : [];
      expect(labels).toEqual(["Attached image(s) from tool result:", `[image id ${IMAGE_ID}: shots/left.png]`, "[image id img-27042f4e6eca: shots/right.png]", `[image id ${IMAGE_ID}]`]);
    }
  });

  test("an image withheld from a model without image input does not resolve", () => {
    const served = createServedImages();
    serve(served, [{ kind: "user", content: [{ type: "text", text: "look" }, IMAGE] }], false);
    expect(served.resolve(IMAGE_ID)).toBeUndefined();
  });
});
