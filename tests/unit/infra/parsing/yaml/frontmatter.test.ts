import { describe, it, expect } from "bun:test";
import { parseFrontmatter } from "../../../../../src/infra/parsing/yaml/frontmatter";

describe("parseFrontmatter", () => {
  it("keeps date text, list values and the blank line before the body", () => {
    const content = "---\ndate: 2026-03-14\ntags: [a, b]\n---\n\nBody";
    expect(parseFrontmatter(content)).toEqual({
      frontmatter: { date: "2026-03-14", tags: ["a", "b"] },
      body: "\nBody",
    });
  });

  it("returns null for malformed YAML", () => {
    const content = [
      "---",
      "broken: [yaml: {{{",
      "---",
      "Body content.",
    ].join("\n");

    expect(parseFrontmatter(content)).toBeNull();
  });

  it("recovers an unquoted colon without pulling inline comments into values", () => {
    const content = [
      "---",
      "name: pdf-processing",
      "description: Use when: the user asks about PDFs # trigger note",
      "user-invocable: false # reason: hidden",
      "---",
      "Body content.",
    ].join("\n");

    expect(parseFrontmatter(content)).toEqual({
      frontmatter: { name: "pdf-processing", description: "Use when: the user asks about PDFs", "user-invocable": false },
      body: "Body content.",
    });
  });

  it("returns empty body when frontmatter only (no trailing content)", () => {
    const content = ["---", "title: Only FM", "---"].join("\n");

    const result = parseFrontmatter(content);
    expect(result).not.toBeNull();
    expect(result!.frontmatter.title).toBe("Only FM");
    expect(result!.body).toBe("");
  });

  it("returns null when YAML parses to null", () => {
    const content = ["---", "", "---", "Body"].join("\n");
    expect(parseFrontmatter(content)).toBeNull();
  });

  it("reads frontmatter written for js-yaml 4: a flow line below its key, a merge key, and a sequence key", () => {
    const content = [
      "---",
      "tags: [one,",
      "two]",
      "base: &base { disable-model-invocation: true, dependencies: [research] }",
      "<<: *base",
      "? [joined, key]",
      ": value",
      "---",
      "Body",
    ].join("\n");

    expect(parseFrontmatter(content)?.frontmatter).toEqual({
      tags: ["one", "two"],
      base: { "disable-model-invocation": true, dependencies: ["research"] },
      "disable-model-invocation": true,
      dependencies: ["research"],
      "joined,key": "value",
    });
  });

  it("does not match --- that is not at the start of the string", () => {
    const content = "Some preamble\n---\ntitle: Nope\n---\nBody";
    expect(parseFrontmatter(content)).toBeNull();
  });

  it("handles Windows-style line endings (CRLF)", () => {
    const content = "---\r\ntitle: CRLF\r\n---\r\nBody";
    const result = parseFrontmatter(content);
    expect(result).not.toBeNull();
    expect(result!.frontmatter.title).toBe("CRLF");
    expect(result!.body).toBe("Body");
  });
});
