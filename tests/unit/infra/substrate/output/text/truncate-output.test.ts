import { describe, expect, test } from "bun:test";
import { truncateUtf8Prefix } from "../../../../../../src/infra/substrate/output/text/truncate-output.js";

describe("truncateUtf8Prefix", () => {
  test("keeps the longest whole UTF-8 prefix at and inside a scalar boundary", () => {
    const text = "\u{1F600}\u{1F601}";
    expect(truncateUtf8Prefix(text, 4)).toBe("\u{1F600}");
    expect(truncateUtf8Prefix(text, 7)).toBe("\u{1F600}");
  });
});
