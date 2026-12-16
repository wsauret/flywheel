import { describe, expect, test } from "bun:test";

import { collapsedMarkup, splitCollapsedValue } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/handoff-normalize.js";

describe("splitCollapsedValue", () => {
  // A real refused handoff used a field closer instead of the parameter closer.
  test("ends a wire fragment at the field's own closer when it comes first", () => {
    expect(splitCollapsedValue("direct_access", 'Open the app.</direct_access>\n<parameter name="overview">No overview screen.</overview>\n<parameter name="screens">[{"name": "home"}]')).toEqual({
      value: "Open the app.",
      fragments: [{ name: "overview", body: "No overview screen." }, { name: "screens", body: '[{"name": "home"}]' }],
    });
  });

  test("reads a mangled unclosed fragment without its trailing scaffolding", () => {
    expect(splitCollapsedValue("summary", 'Done.</summary>\n<artifacts">{"files_modified": ["b.ts"]}\n</invoke>\n</function_calls>')).toEqual({
      value: "Done.",
      fragments: [{ name: "artifacts", body: '{"files_modified": ["b.ts"]}' }],
    });
  });

  test("drops empty fragments and bare tool-call scaffolding", () => {
    expect(splitCollapsedValue("summary", 'Elegance review prose.</summary>\n<parameter name="files_modified">')).toEqual({ value: "Elegance review prose.", fragments: [] });
    expect(splitCollapsedValue("summary", 'Done.</summary>\n<invoke name="handoff">\n<parameter name="artifacts">\n</parameter>\n</invoke>\n</function_calls>')).toEqual({ value: "Done.", fragments: [] });
    expect(splitCollapsedValue("summary", "Reviewed the change. No findings.</parameter>\n</invoke>\n")).toEqual({ value: "Reviewed the change. No findings.", fragments: [] });
  });
});

describe("collapsedMarkup", () => {
  test("does not treat an isolated closer or adjacent HTML tags as a seam", () => {
    expect(collapsedMarkup("summary", "Done.</summary>")).toBeUndefined();
    // Another field's closer before an ordinary tag is quoted markup, not a seam.
    expect(collapsedMarkup("summary", "Renders </b> <i>text</i> inline.")).toBeUndefined();
  });
});
