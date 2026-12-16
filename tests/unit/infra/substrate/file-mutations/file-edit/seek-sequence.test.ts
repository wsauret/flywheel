import { describe, expect, it } from "bun:test";

import { applyIndentDelta, indentDelta, seekSequence } from "../../../../../../src/infra/substrate/file-mutations/file-edit/seek-sequence.js";

describe("seek sequence", () => {
  // The first four cases are the Codex CLI's own seek_sequence tests
  // that THIRD-PARTY-NOTICES.md credits.
  it("finds an exact sequence", () => {
    expect(seekSequence(["foo", "bar", "baz"], ["bar", "baz"], 0, false)).toEqual({ index: 1, kind: "exact", indentDelta: { kind: "none" } });
  });

  it("ignores trailing whitespace at the rstrip tier", () => {
    expect(seekSequence(["foo   ", "bar\t\t"], ["foo", "bar"], 0, false)).toMatchObject({ index: 0, kind: "rstrip" });
  });

  it("ignores both margins at the trim tier", () => {
    expect(seekSequence(["    foo   ", "   bar\t"], ["foo", "bar"], 0, false)).toMatchObject({ index: 0, kind: "trim" });
  });

  it("returns no match when the pattern is longer than the input", () => {
    expect(seekSequence(["just one line"], ["too", "many", "lines"], 0, false)).toBeUndefined();
  });

  it("folds typographic punctuation and spaces at the unicode tier", () => {
    expect(seekSequence(["say “hi” — now"], ["say \"hi\" - now"], 0, false)).toMatchObject({ index: 0, kind: "unicode" });
  });

  it("keeps blank lines exact inside a unique partial sequence", () => {
    expect(seekSequence(
      ["heading with details", "", "tail with details"],
      ["heading", "", "tail"],
      0,
      false,
    )).toMatchObject({ index: 0, kind: "substring" });
    expect(seekSequence(["heading with details", "not blank", "tail with details"], ["heading", "", "tail"], 0, false)).toBeUndefined();
  });

  it("prefers an exact match to a looser one earlier in the file", () => {
    expect(seekSequence(["  a", "a"], ["a"], 0, false)).toMatchObject({ index: 1, kind: "exact" });
  });

  it("restricts end-of-file matches to the tail", () => {
    const lines = ["first", "second", "  tail  "];
    expect(seekSequence(lines, ["tail"], 0, true)).toMatchObject({ index: 2, kind: "trim" });
    expect(seekSequence(lines, ["first"], 0, true)).toBeUndefined();
    expect(seekSequence(lines, [], 5, true)).toEqual({ index: 3, kind: "exact", indentDelta: { kind: "none" } });
  });

  it("does not let a trim match swallow a byte order mark", () => {
    expect(seekSequence(["﻿one", "two"], ["one"], 0, false)).toBeUndefined();
  });

  it("ignores blank lines when removing indentation and rejects incompatible prefixes", () => {
    expect(seekSequence(["  one", "", "  two"], ["\t  one", "", "\t  two"], 0, false)).toEqual({ index: 0, kind: "trim", indentDelta: { kind: "remove", prefix: "\t" } });
    expect(indentDelta("\t", "    ")).toBeUndefined();
  });

  it("re-indents non-blank replacement lines by the observed shift", () => {
    expect(applyIndentDelta(["uno", "", "dos"], { kind: "add", prefix: "\t" })).toEqual(["\tuno", "", "\tdos"]);
  });
});
