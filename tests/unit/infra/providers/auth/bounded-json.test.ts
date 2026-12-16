import { describe, expect, it } from "bun:test";
import { BoundedJsonError, readBoundedJson } from "../../../../../src/infra/providers/auth/bounded-json.js";

async function errorFrom(response: Response, maxBytes: number): Promise<BoundedJsonError> {
  const error = await readBoundedJson(response, maxBytes).then(
    () => null,
    (failure: unknown) => failure,
  );
  if (!(error instanceof BoundedJsonError)) return expect.unreachable("Expected BoundedJsonError");
  return error;
}

describe("readBoundedJson", () => {
  it("accepts valid JSON at the exact byte limit", async () => {
    await expect(readBoundedJson(new Response('{"value":[1,true,null]}'), 23)).resolves.toEqual({ value: [1, true, null] });
  });

  it("rejects a missing body with a fixed safe error", async () => {
    const error = await errorFrom(new Response(null), 128);
    expect(error.kind).toBe("missing_body");
    expect(error.message).toBe("JSON response body is missing");
  });

  it("rejects malformed JSON without including body text", async () => {
    const body = "secret malformed body";
    const error = await errorFrom(new Response(body), 128);
    expect(error.kind).toBe("malformed_json");
    expect(error.message).toBe("JSON response body is malformed");
  });

  it("rejects an oversized declared length before reading", async () => {
    const response = new Response("{}", { headers: { "content-length": "129" } });
    const error = await errorFrom(response, 128);
    expect(response.bodyUsed).toBe(false);
    expect(error.kind).toBe("body_too_large");
    expect(error.message).toBe("JSON response body exceeds the size limit");
  });

  it("cancels and rejects a streamed body that crosses the bound", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(80));
        controller.enqueue(new Uint8Array(80));
      },
      cancel() {
        cancelled = true;
      },
    });
    const error = await errorFrom(new Response(body), 128);
    expect(error.kind).toBe("body_too_large");
    expect(cancelled).toBe(true);
  });
});
