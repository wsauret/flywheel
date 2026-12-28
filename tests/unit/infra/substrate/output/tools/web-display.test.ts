import { describe, expect, it } from "bun:test";

import { resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js";

/** The row of one web call, whose result states `page` as the name of the page that the row names. */
function row(input: { [key: string]: unknown }, page?: string) {
  return resolveToolRowPresentation("web", input, "/project", { targetDescription: page }).presentation;
}

// PI-INTERACTION-222
describe("web tool display", () => {
  it("says what the first operation looks for and counts the others", () => {
    expect(row({ search_query: [{ q: "bun release notes" }, { q: "bun 1.5" }], open: [{ ref_id: "https://bun.com/blog" }] })).toEqual({ name: "Web", detail: 'Search "bun release notes" +2 more' });
    expect(row({ find: [{ ref_id: "https://exa.ai/docs/reference/get-contents", pattern: "statuses" }] }).detail).toBe('Find "statuses" in exa.ai/docs/reference/get-contents');
    expect(row({ click: [{ ref_id: "turn1view0", id: 3 }] }).detail).toBe("Follow a link");
  });

  it("names a page by the title its result states, else by its address, and never by a reference", () => {
    const open = (ref_id: string) => ({ open: [{ ref_id }] });
    expect(row(open("https://bun.com/blog/release?utm_source=x#top")).detail).toBe("Open bun.com/blog/release");
    expect(row(open("https://bun.com/")).detail).toBe("Open bun.com");
    for (const ref of ["search4", "view5", "turn0search0", "turn1view0"]) expect(row(open(ref)).detail).toBe("Open a search result");
    expect(row(open("search4"), "Contents API - Exa").detail).toBe("Open Contents API - Exa");
    // A page without a title is named by the URL that its result states.
    expect(row(open("search4"), "https://example.com/missing?x=1").detail).toBe("Open example.com/missing");
    expect(row({ find: [{ ref_id: "view5", pattern: "statuses" }] }, "Contents API - Exa").detail).toBe('Find "statuses" in Contents API - Exa');
    expect(row({ click: [{ ref_id: "view5", id: 3 }] }, "Contents API - Exa").detail).toBe("Follow a link to Contents API - Exa");
  });

  // A recorded call keeps the text that the model sent, before dispatch read it as lists.
  it("reads the shapes that recorded calls hold", () => {
    expect(row({ search_query: '[{"q":"web search api"},{"q":"exa contents"}]', response_length: "short" }).detail).toBe('Search "web search api" +1 more');
    expect(row({ open: '[{"ref_id":"search4"},{"ref_id":"search9"}]', response_length: "short" }).detail).toBe("Open a search result +1 more");
    expect(row({ open: { ref_id: "https://a.com/x" } }).detail).toBe("Open a.com/x");
    expect(row({ action: "search", query: "bun release notes" }).detail).toBe('Search "bun release notes"');
    expect(row({ action: "open", url: "https://a.com/x" }).detail).toBe("Open a.com/x");
    expect(row({ search_query: [{ query: "bun" }, { q: "exa" }], click: [{ url: "view3", id: 2 }] }).detail).toBe('Search "bun" +2 more');
    expect(row({ open: '[{"url":"https://a.com/x","line":"12"}]' }).detail).toBe("Open a.com/x");
    expect(row({ find: { url: "view3", text: "updates" } }, "Release notes").detail).toBe('Find "updates" in Release notes');
  });

  it("keeps its neutral name while the input is absent, cut, or unreadable", () => {
    for (const input of [{}, { open: '[{"ref_id":"sea' }, { open: [null, 3, {}] }, { search_query: "bun" }, { find: [{ ref_id: "view5" }] }, { action: "search" }]) {
      expect(row(input)).toEqual({ name: "Web", detail: "" });
    }
  });
});
