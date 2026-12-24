/** The one bounded mutation-diff contract: what it retains, what it omits, and
 *  that what it retains still decodes through its own strict schema. */

import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import {
  buildMutationDiff,
  MUTATION_DIFF_BOUND,
  MutationDiffSchema,
  type MutationDiff,
} from "../../../../../src/infra/substrate/file-mutations/mutation-diff.js";

function decoded(diff: MutationDiff): MutationDiff {
  return Schema.decodeUnknownSync(MutationDiffSchema, { onExcessProperty: "error" })(JSON.parse(JSON.stringify(diff)));
}

describe("the diff of one mutation", () => {
  it("round-trips only changed targets, distinguishing empty files from absent ones", () => {
    const diff = buildMutationDiff([
      { path: "same.md", before: { kind: "text", text: "one\n" }, after: { kind: "text", text: "one\n" } },
      { path: "absent.md", before: { kind: "absent" }, after: { kind: "absent" } },
      { path: "added.md", before: { kind: "absent" }, after: { kind: "text", text: "one\n" } },
      { path: "changed.md", before: { kind: "text", text: "one\n" }, after: { kind: "text", text: "two\n" } },
      { path: "gone.md", before: { kind: "text", text: "one\n" }, after: { kind: "absent" } },
      { path: "created.md", before: { kind: "absent" }, after: { kind: "text", text: "" } },
      { path: "emptied.md", before: { kind: "text", text: "one\n" }, after: { kind: "text", text: "" } },
    ]);

    expect(diff.version).toBe(1);
    expect(diff.omissions).toEqual([]);
    expect(diff.files.map((file) => [file.path, file.change])).toEqual([
      ["added.md", "added"],
      ["changed.md", "modified"],
      ["gone.md", "removed"],
      ["created.md", "added"],
      ["emptied.md", "modified"],
    ]);
    const changed = diff.files[1];
    if (!changed) throw new Error("expected the modified file");
    expect(changed.unifiedDiff).toContain("-one");
    expect(changed.unifiedDiff).toContain("+two");
    expect(changed.unifiedDiff).toContain("changed.md");
    expect(decoded(diff)).toEqual(diff);
  });

  it("omits a target whose text carries a secret, and keeps no bytes of it", () => {
    const secret = ["sk", "proj", "aB3".repeat(12)].join("-");
    const opaque = "aB3dE5fG7hJ9kLmN2pQrS4tUvW6xYz8+";
    const diff = buildMutationDiff([
      { path: "poisoned.md", before: { kind: "absent" }, after: { kind: "text", text: `token: ${secret}\n` } },
      { path: "clean.md", before: { kind: "absent" }, after: { kind: "text", text: `identifier ${opaque}\n` } },
    ]);

    expect(diff.omissions).toEqual([{ path: "poisoned.md", reason: "sensitive" }]);
    expect(diff.files.map((file) => file.path)).toEqual(["clean.md"]);
    expect(diff.files[0]?.unifiedDiff).toContain(opaque);
    expect(JSON.stringify(diff)).not.toContain(secret);
  });

  it("ignores credential-like paths and unchanged content outside the hunk", () => {
    const fixture = `Bearer ${["xai", "listing", "token"].join("-")}`;
    const credentialLikePath = `Bearer ${["xai", "listing", "path"].join("-")}`;
    const unchanged = `${"context\n".repeat(4)}fixture: ${fixture}\n`;
    const diff = buildMutationDiff([{
      path: credentialLikePath,
      before: { kind: "text", text: `before\n${unchanged}` },
      after: { kind: "text", text: `after\n${unchanged}` },
    }]);

    expect(diff.omissions).toEqual([]);
    expect(diff.files[0]?.unifiedDiff).toContain("-before");
    expect(diff.files[0]?.unifiedDiff).toContain("+after");
    expect(diff.files[0]?.unifiedDiff).not.toContain(fixture);
    expect(diff.files[0]?.unifiedDiff).toContain(credentialLikePath);
  });

  it("keeps patches for files and collections above the old source bounds", () => {
    const prefix = `${"x".repeat(30)}\n`.repeat(5_000);
    const targets = Array.from({ length: 8 }, (_, index) => ({
      path: `large-${index}.md`,
      before: { kind: "text" as const, text: `${prefix}before\n` },
      after: { kind: "text" as const, text: `${prefix}after\n` },
    }));

    const diff = buildMutationDiff(targets);

    expect(diff.omissions).toEqual([]);
    expect(diff.files.map((file) => file.path)).toEqual(targets.map((target) => target.path));
    expect(diff.files.every((file) => file.unifiedDiff.includes("-before") && file.unifiedDiff.includes("+after"))).toBe(true);
  });

  it("retains 1,000 rendered lines per file and counts the rest", () => {
    const diff = buildMutationDiff([{
      path: "many.md",
      before: { kind: "absent" },
      after: { kind: "text", text: "line\n".repeat(1_007) },
    }]);

    expect(diff.omissions).toEqual([]);
    expect(diff.files[0]).toMatchObject({ path: "many.md", omittedLines: 7 });
    expect(diff.files[0]?.unifiedDiff.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).length).toBe(1_000);
    expect(decoded(diff)).toEqual(diff);
  });

  it("retains all bytes of a long single-line edit without applying a source-size bound", () => {
    const before = "a".repeat(300_000);
    const after = "b".repeat(300_000);
    const diff = decoded(buildMutationDiff([{ path: "long.txt", before: { kind: "text", text: before }, after: { kind: "text", text: after } }]));
    expect(diff.omissions).toEqual([]);
    expect(diff.files[0]?.unifiedDiff).toContain(`-${before}\n`);
    expect(diff.files[0]?.unifiedDiff).toContain(`+${after}\n`);
    expect(diff.files[0]?.omittedLines ?? 0).toBe(0);
  });

  it("omits a bounded target with too many lines or edits, and keeps every other bounded diff whole", () => {
    const text = (count: number, line: (index: number) => string) => ({ kind: "text" as const, text: Array.from({ length: count }, (_, index) => `${line(index)}\n`).join("") });
    const bounded = (path: string, before: ReturnType<typeof text> | { kind: "absent" }, after: ReturnType<typeof text>) => ({ path, before, after, bounded: true });
    const { lines, edits } = MUTATION_DIFF_BOUND;
    const targets = [
      bounded("rewritten", text(2_000, (index) => `old ${index}`), text(2_000, (index) => `new ${index}`)),
      bounded("long", { kind: "absent" }, text(lines, (index) => `${index}`)),
      bounded("small", text(2_000, (index) => `${index}`), text(2_000, (index) => index % 100 === 0 ? "changed" : `${index}`)),
      bounded("created", { kind: "absent" }, text(edits * 2, (index) => `${index}`)),
    ];
    const diff = decoded(buildMutationDiff(targets));
    expect(diff.omissions).toEqual([{ path: "rewritten", reason: "target_over_bound" }, { path: "long", reason: "target_over_bound" }]);
    expect(diff.files).toEqual(buildMutationDiff(targets.slice(2).map(({ bounded: _, ...target }) => target)).files);
    expect(buildMutationDiff([{ ...targets[0]!, bounded: false }]).files).toHaveLength(1);
  });

  it("is refused by its own schema when a field it does not declare appears", () => {
    const strict = Schema.decodeUnknownSync(MutationDiffSchema, { onExcessProperty: "error" });

    expect(() => strict({ version: 1, files: [], omissions: [], extra: 1 })).toThrow();
    expect(() => strict({ version: 2, files: [], omissions: [] })).toThrow();
    expect(() => strict({ version: 1, files: [{ path: "f.md", change: "renamed", unifiedDiff: "" }], omissions: [] })).toThrow();
  });
});