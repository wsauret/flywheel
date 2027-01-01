import { describe, expect, it } from "bun:test"
import { commentsText } from "../../../../../src/infra/substrate/events/message-text.js"

describe("commentsText", () => {
  it("names each comment's place and escapes what could close an element", () => {
    expect(commentsText({
      root: "/repo",
      comments: [
        { id: "c1", anchor: { path: "src/a.ts", side: "new", line: 3, endLine: 4, quote: ["if (a < b) {", '  say("</text>");'] }, body: "Why <b>here</b> & not there?</text></comment>" },
        { id: "c2", anchor: { path: 'b".md', side: "old", line: 1, endLine: 1, quote: ["ok"] }, body: "ok" },
      ],
    })).toBe([
      '<review-comments root="/repo">',
      '<comment id="c1" path="src/a.ts" side="new" lines="3-4">',
      "<quote>",
      "if (a &lt; b) {",
      "  say(&quot;&lt;/text&gt;&quot;);",
      "</quote>",
      "<text>Why &lt;b&gt;here&lt;/b&gt; &amp; not there?&lt;/text&gt;&lt;/comment&gt;</text>",
      "</comment>",
      '<comment id="c2" path="b&quot;.md" side="old" lines="1">',
      "<quote>",
      "ok",
      "</quote>",
      "<text>ok</text>",
      "</comment>",
      "</review-comments>",
    ].join("\n"))
  })

  it("says when a quote does not hold every line of its span", () => {
    const text = commentsText({ root: "/repo", comments: [{ id: "c1", anchor: { path: "a.ts", side: "new", line: 1, endLine: 60, quote: ["first"] }, body: "Split this" }] })
    expect(text).toContain('lines="1-60">\n<quote partial="true">\nfirst\n</quote>')
  })
})
