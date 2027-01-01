import { describe, expect, it } from "bun:test"
import { codeFileReference, linkDestination, pullRequestName, withoutUnfinishedReference } from "../../../../src/protocol/client/reply-links.js"

describe("a file path in code", () => {
  it.each([
    ["src/app.ts", "src/app.ts", undefined],
    ["src/app.ts:218", "src/app.ts", 218],
    ["src/app.ts:218:7", "src/app.ts", 218],
    ["src/app.ts:218-230", "src/app.ts", 218],
    ["src/app.ts#L12-L20", "src/app.ts", 12],
    ["connection.ts:218", "connection.ts", 218],
    ["/Users/me/out/page.html", "/Users/me/out/page.html", undefined],
    ["C:\\src\\app.ts:12", "C:\\src\\app.ts", 12],
    ["../docs/a.md", "../docs/a.md", undefined],
    ["src/.env", "src/.env", undefined],
    ["src/routes/[id]/+page.svelte", "src/routes/[id]/+page.svelte", undefined],
  ])("names a file: %s", (code, path, line) => {
    const reference = codeFileReference(code)
    expect([reference?.path, reference?.line]).toEqual([path, line])
  })

  it.each([
    "RELAY_DEBUG", "v1.2.3", "example.com", "example.com:443", "example.com/docs/a.html", "foo.bar()", "foo.bar", "connection.ts",
    "and/or", "application/json", "localhost:3000", "127.0.0.1:3000", "https://example.com/a.ts", "origin/v1.2", "src/**/*.ts", "src/app/", "bun run src/app.ts", "",
  ])("stays plain: %s", (code) => {
    expect(codeFileReference(code)).toBeUndefined()
  })
})

it.each([
  ["https://github.com/acme/flywheel/pull/1612", "flywheel #1612"],
  ["https://github.com/acme/next.js/pull/88/", "next.js #88"],
  ["https://github.com/acme/flywheel/pull/1612/files", "flywheel #1612"],
  ["https://github.com/acme/flywheel/pull/1612#discussion_r1", undefined],
  ["https://github.com/acme/flywheel/issues/1612", undefined],
  ["https://github.com/acme/flywheel/pulls", undefined],
  ["https://github.com.evil.example/acme/flywheel/pull/1", undefined],
  ["http://github.com/acme/flywheel/pull/1", undefined],
])("names the pull request at %s", (address, name) => {
  expect(pullRequestName(address)).toBe(name)
})

it("keeps the line of a linked file apart from its path, in each form that tools write", () => {
  for (const href of ["src/app.ts:12-20", "src/app.ts#L12-L20", "file:///src/app.ts#L12-L20"]) {
    expect(linkDestination(href, "open")).toMatchObject({ kind: "file", place: ":12-20", line: 12 })
  }
})

describe("text that still arrives", () => {
  const shownWhile = (text: string) => Array.from({ length: text.length }, (_, end) => withoutUnfinishedReference(text.slice(0, end + 1)))

  it.each([
    ["a pull request address", "See https://github.com/acme/flywheel/pull/1", /^(?:S|Se|See|See |See https:\/\/github\.com\/acme\/flywheel\/pull\/1)$/],
    ["a path in code", "In `src/a.ts:2`", /^(?:I|In|In |In `src\/a\.ts:2`)$/],
    ["a link destination", "[a](src/a.ts:2)", /^(?:\[|\[a|\[a\]|\[a\]\(src\/a\.ts:2\))$/],
  ])("shows %s only when it is whole", (_name, text, allowed) => {
    const shown = shownWhile(text)
    for (const step of shown) expect(step).toMatch(allowed)
    expect(shown.at(-1)).toBe(text)
  })

  it.each([
    "See https://example.com/do", "See https://github.com/acme/flywheel/issues/1", "Run `bun run te", "```ts\nconst a = `src/a", "```\na\n```", "The end.",
  ])("holds nothing else back: %j", (text) => {
    expect(withoutUnfinishedReference(text)).toBe(text)
  })
})
