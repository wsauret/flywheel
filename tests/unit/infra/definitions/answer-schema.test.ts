import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { answerSchema, checkAnswer } from "../../../../src/infra/definitions/answer-schema.js"

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a schema and an answer that models write
const answer = (schema: unknown, value: unknown) => Result.match(Result.flatMap(answerSchema(schema), (compiled) => checkAnswer(compiled, value)), {
  onSuccess: (checked) => ({ checked }),
  onFailure: (problem) => ({ problem }),
})

describe("the answer schema of a script", () => {
  test("is the pinned upstream code with only its listed edits", async () => {
    const upstream = await Bun.file(new URL("upstream-answer-schema.txt", import.meta.url)).text()
    expect(new Bun.CryptoHasher("sha256").update(upstream).digest("hex")).toBe("1f66e4620e383e8dea7474fc6a78f00c8354664eaaa51dd223eda39edc80beca")
    const copy = await Bun.file(new URL("../../../../src/infra/definitions/answer-schema.ts", import.meta.url)).text()
    const original = copy
      .split("\n").filter((line) => !line.trimStart().startsWith("// oxlint")).join("\n")
      .replaceAll("AnswerSchema", "Output")
      .replace("export function answerSchema(", "export function output(")
      .replace("export function checkAnswer(", "export function check(")
      .replace("\nfunction compile(", "\nexport function compile(")
      .replace("  const problems = malformed(json)\n  if (problems !== undefined) return Result.fail(problems)\n", "")
      .replace(`{ errors: "all", onExcessProperty: "error" }`, `{ errors: "all" }`)
    expect(original).toEndWith(`\n${upstream}`)
  })

  test("names each problem by its path, also below a wrapped root and through a definition", () => {
    const bugs = { type: "object", properties: { bugs: { type: "array", items: { type: "string" } } }, required: ["bugs"], additionalProperties: false }
    expect(answer(bugs, { bugs: 7 })).toEqual({ problem: "- bugs: Expected array" })
    expect(answer({ type: "array", items: { $ref: "#/$defs/n" }, $defs: { n: { type: "integer", minimum: 1 } } }, { value: [1, 0] })).toEqual({ problem: "- [1]: Expected a value greater than or equal to 1" })
  })

  test("gives a wrapped value as itself, and refuses a key that a closed object does not declare", () => {
    expect(answer({ type: "array", items: { type: "string" } }, { value: ["a"] })).toEqual({ checked: ["a"] })
    expect(answer({ type: "array", items: { type: "string" } }, { value: ["a"], summary: "done" })).toHaveProperty("problem")
    const object = { type: "object", properties: { a: { type: "string" } }, required: ["a"] }
    expect(answer({ ...object, additionalProperties: false }, { a: "x", summary: "done" })).toEqual({ problem: "- summary: Expected no excess property" })
    expect(answer(object, { a: "x", summary: "done" })).toEqual({ checked: { a: "x", summary: "done" } })
  })

  test("refuses a schema that it cannot check an answer against", () => {
    expect(answer("text", {})).toEqual({ problem: "schema must be a JSON Schema object." })
    expect(answer({ type: "object", $ref: "https://example.com/x" }, {})).toMatchObject({ problem: expect.stringContaining("Unsupported $ref") })
  })

  test.each([
    ["type", { type: "strin" }],
    ["type", { type: ["string", 5] }],
    ["properties.a.type", { type: "object", properties: { a: { type: "text" } } }],
    ["items", { type: "array", items: 5 }],
    ["required", { type: "object", required: "a" }],
    ["anyOf", { anyOf: { type: "string" } }],
    ["enum", { enum: "a" }],
    ["$defs.n.type", { $ref: "#/$defs/n", $defs: { n: { type: "number of bugs" } } }],
    ["minLength", { type: "string", minLength: "2" }],
  ])("refuses a schema with a malformed %s, which would check nothing", (path, schema) => {
    expect(answer(schema, {})).toMatchObject({ problem: expect.stringContaining(`schema is not a valid JSON Schema:\n- ${path}`) })
  })

  test("takes every form of a valid schema", () => {
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema", title: "Findings", type: "object", required: ["kind"],
      properties: {
        kind: { enum: ["bug", null, 3] }, score: { type: ["integer", "null"], minimum: 0, maximum: 5 }, text: { type: "string", minLength: 1, pattern: "^a", description: "Text." },
        list: { type: "array", items: true, minItems: 1 }, either: { anyOf: [{ type: "string" }, { $ref: "#/$defs/n" }] }, fixed: { const: 1 }, any: {},
      },
      additionalProperties: true, $defs: { n: { type: "number" } },
    }
    const value = { kind: null, score: 2, text: "b", list: [1], either: 3, fixed: 1, any: [], more: "x" }
    expect(answer(schema, value)).toEqual({ checked: value })
  })
})
