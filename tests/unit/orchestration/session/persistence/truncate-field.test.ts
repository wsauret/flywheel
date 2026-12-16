import { describe, it, expect } from "bun:test";
import { truncateField } from "../../../../../src/orchestration/session/persistence/truncate-field";

describe("truncateField", () => {
  it("keeps complete JSON up to 4096 bytes and cuts at the default limit", () => {
    const fits = "x".repeat(4094);
    expect(truncateField(fits)).toBe(`"${fits}"`);
    expect(truncateField(fits + "yz")).toBe(`"${fits}y`);
  });

  it("backs up to the last complete UTF-8 character at a custom limit", () => {
    expect(truncateField("éé", 4)).toBe('"é');
  });

  it("distinguishes unserializable values from null and undefined", () => {
    expect(truncateField(undefined)).toBe("null");
    expect(truncateField(null)).toBe("null");
    const circular: { [key: string]: unknown } = {};
    circular.self = circular;
    expect(truncateField(circular)).toBe("<unserializable>");
  });
});
