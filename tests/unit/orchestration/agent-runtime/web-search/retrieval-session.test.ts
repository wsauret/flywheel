import { describe, expect, it } from "bun:test";
import { createRetrievalStore } from "../../../../../src/orchestration/agent-runtime/web-search/retrieval-session.js";
import type { RetrievalDocument } from "../../../../../src/orchestration/agent-runtime/web-search/retrieval-session.js";

function doc(url: string): RetrievalDocument {
  return { url, lines: ["one line"], links: [] };
}

describe("retrieval store", () => {
  it("updates the cached document for every existing ref when a URL reopens", () => {
    const session = createRetrievalStore().session("s");
    const searchRef = session.mintResultRef("https://a/");
    const viewRef = session.saveDocument(doc("https://a/"));
    const updated: RetrievalDocument = { url: "https://a/", lines: ["new content"], links: [] };
    const secondRef = session.saveDocument(updated);
    expect(session.document(searchRef)).toBe(updated);
    expect(session.document(viewRef)).toBe(updated);
    expect(session.document(secondRef)).toBe(updated);
    expect(session.document("https://a/")).toBe(updated);
  });

  it("access refreshes document recency, protecting it from eviction", () => {
    const session = createRetrievalStore().session("s");
    for (let index = 0; index < 50; index += 1) {
      session.saveDocument(doc(`https://page-${index}/`));
    }
    session.document("https://page-0/");
    session.saveDocument(doc("https://one-more/"));
    expect(session.document("https://page-0/")).toBeDefined();
    expect(session.document("https://page-1/")).toBeUndefined();
  });

  it("evicts the oldest ref past the per-session ref bound", () => {
    const session = createRetrievalStore().session("s");
    const first = session.mintResultRef("https://first/");
    for (let index = 0; index < 500; index += 1) {
      session.mintResultRef(`https://later-${index}/`);
    }
    expect(session.resolveUrl(first)).toBeUndefined();
  });

  it("evicts the least recently used session past the store bound", () => {
    const store = createRetrievalStore();
    const ref = store.session("first").mintResultRef("https://a/");
    const older = store.session("second").mintResultRef("https://b/");
    for (let index = 0; index < 62; index += 1) {
      store.session(`filler-${index}`);
    }
    expect(store.session("first").resolveUrl(ref)).toBe("https://a/");
    store.session("one-more");
    expect(store.session("first").resolveUrl(ref)).toBe("https://a/");
    expect(store.session("second").resolveUrl(older)).toBeUndefined();
  });

});
