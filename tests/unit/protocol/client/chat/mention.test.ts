import { describe, expect, test } from "bun:test"

import { insertMention, mentionAt } from "../../../../../src/protocol/client/chat/mention.js"

describe("composer file mentions", () => {
  test("finds the @ token the caret is in, at the start or after whitespace only", () => {
    expect(mentionAt("@", 1)).toEqual({ start: 0, end: 1, query: "" })
    expect(mentionAt("look at @src/ap and", 15)).toEqual({ start: 8, end: 15, query: "src/ap" })
    expect(mentionAt("mail me@example.com", 19)).toBeUndefined()
    expect(mentionAt("look at @src/app.ts ", 20)).toBeUndefined()
    expect(mentionAt("nothing here", 5)).toBeUndefined()
  })

  test("replaces the token with the path and a trailing space, caret after it", () => {
    const token = mentionAt("read @src and tell", 9)!
    expect(insertMention("read @src and tell", token, "src/app.ts")).toEqual({ text: "read @src/app.ts and tell", caret: 16 })
    expect(insertMention("see @doc", mentionAt("see @doc", 8)!, "docs/my notes.md")).toEqual({ text: "see @\"docs/my notes.md\" ", caret: 24 })
  })

  test("a directory completes to a slash and keeps the picker open", () => {
    const result = insertMention("see @sr", mentionAt("see @sr", 7)!, "src", true)
    expect(result).toEqual({ text: "see @src/", caret: 9 })
    expect(mentionAt(result.text, result.caret)).toEqual({ start: 4, end: 9, query: "src/" })
  })
})
