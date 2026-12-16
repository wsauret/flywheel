import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import {
  ArtifactContractSchema,
  ArtifactContractsFrontmatterSchema,
} from "../../../../src/workflows/schema/artifact-contracts.js";

describe("artifact contract codecs", () => {
  it("round-trips durable writes and normalizes transient forms to bare ids", () => {
    const durable = { id: "plan", lifetime: "durable", supersedes: ["draft"] } as const;
    const decoded = Schema.decodeUnknownSync(ArtifactContractsFrontmatterSchema)([
      "review", { id: "notes", lifetime: "transient" }, { id: "report", lifetime: "transient", supersedes: [] }, durable,
    ]);
    expect(decoded).toEqual([
      { id: "review", lifetime: "transient" },
      { id: "notes", lifetime: "transient" },
      { id: "report", lifetime: "transient" },
      durable,
    ]);
    expect(Schema.encodeSync(ArtifactContractsFrontmatterSchema)(decoded)).toEqual(["review", "notes", "report", durable]);
  });

  it.each([
    { id: "x", lifetime: "unknown" },
    { id: "x", lifetime: "transient", supersedes: ["prior"] },
    { id: "x", lifetime: "durable" },
    { id: "x", lifetime: "durable", supersedes: [""] },
    { id: "x", lifetime: "durable", supersedes: ["y", "y"] },
    { id: "x", lifetime: "durable", supersedes: ["x"] },
  ])("rejects invalid frontmatter contract %#", (contract) => {
    expect(() => Schema.decodeUnknownSync(ArtifactContractsFrontmatterSchema)([contract])).toThrow();
  });

  it("keeps canonical artifact contracts strict", () => {
    expect(() => Schema.decodeUnknownSync(ArtifactContractSchema)({ id: "plan", lifetime: "durable" })).toThrow();
    expect(() => Schema.decodeUnknownSync(ArtifactContractSchema)({ id: "plan", lifetime: "transient", supersedes: [] })).toThrow();
  });
});
