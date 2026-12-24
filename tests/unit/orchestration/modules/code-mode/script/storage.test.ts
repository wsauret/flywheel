import { expect, test } from "bun:test"
import { Effect } from "effect"
import { makeScriptRuntime } from "../../../../../../src/orchestration/modules/code-mode/script/runtime.js"
import { makeStorageReservation } from "../../../../../../src/orchestration/modules/code-mode/script/storage-quota.js"

test("the upstream storage slices match the pinned source", async () => {
  const bytes = await Bun.file(new URL("upstream-storage.txt", import.meta.url)).bytes()
  expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe("982a7da407b5ecf08d805704c8d8fdf59e48f0fa96ac864115597d30658d150d")
})

async function run(source: string, snapshot: readonly (readonly [string, string])[] = []) {
  const runtime = makeScriptRuntime({ descriptors: [], call: () => Effect.die("no tools"), maxToolCalls: 0, maxLogBytes: 0, maxTextBytes: 0 })
  const result = await Effect.runPromise(runtime.execute(source, snapshot))
  if (!result.ok) throw new Error(result.error.message)
  return { value: result.value, writes: result.writes ?? [] }
}

test("a script reads fresh copies and retains only its last write per string key", async () => {
  expect(await run(`
    const input = { items: [1, null, undefined, Infinity], omitted: undefined };
    const returned = store("", input);
    input.items[0] = 2;
    load("").items.push(3);
    store("__proto__", 0);
    store("__proto__", null);
    const old = load("old");
    old.x = 2;
    const original = load("old").x;
    store("old", undefined);
    return [typeof returned, load(""), load("__proto__"), original, typeof load("old"), typeof load("missing")];
  `, [["old", '{"x":1}']])).toEqual({
    value: ["undefined", { items: [1, null, null, null] }, null, 1, "undefined", "undefined"],
    writes: [["", '{"items":[1,null,null,null]}'], ["__proto__", "null"], ["old"]],
  })
})

test("invalid script data and non-string keys fail synchronously without changing pending writes", async () => {
  expect(await run(`
    store("keep", 1);
    return [() => store(0, 1), () => load({}), () => store("keep", 1n)].map(fn => {
        try { fn() } catch (e) { return e.name }
      });
  `)).toEqual({ value: Array.from({ length: 3 }, () => "TypeError"), writes: [["keep", "1"]] })
})

test("refuses a function at any depth with what to do instead, and saves the value of a promise", async () => {
  const refusal = ["TypeError", "store() cannot save a function. Save JSON data, and define the function again in each script that needs it."]
  expect(await run(`
    store("keep", Promise.resolve(2));
    return [() => 1, { list: [() => 1] }, new Map([["fn", () => 1]]), new Set([() => 1])].map(value => {
      try { store("keep", value) } catch (e) { return [e.name, e.message] }
    });
  `)).toEqual({ value: Array.from({ length: 4 }, () => refusal), writes: [["keep", "2"]] })
})

test("rejects secrets in decoded keys, field names and string values without echoing them", async () => {
  expect(await run(`
    const secret = "Bearer\\t" + "a".repeat(20);
    return [() => store(secret, undefined), () => load(secret),
      () => store("a", [{[secret]: 1}]), () => store("b", { nested: [secret] })].map(fn => {
        try { fn() } catch (e) { return e.message }
      });
  `)).toEqual({ value: Array.from({ length: 4 }, () => "Cannot store a recognized secret."), writes: [] })
})

test("counts UTF-16 units of the JSON text and keys, and reclaims space after a delete", async () => {
  const result = await run(`
    const exact = "\\u{10000}".repeat(131071);
    store("a", exact);
    let valueError, branchError;
    try { store("a", exact + "x") } catch (e) { valueError = [e.name, e.message] }
    store("b", exact);
    store("c", exact);
    store("d", "x".repeat(262138));
    try { store("e", 0) } catch (e) { branchError = [e.name, e.message] }
    store("c", undefined);
    store("e", 0);
    return [valueError, branchError, load("a").length, load("e")];
  `)
  expect(result.value).toEqual([
    ["RangeError", expect.stringContaining("262145 characters of JSON")],
    ["RangeError", expect.stringContaining("1048576")],
    262142, 0,
  ])
})

test("bounds pending deletes of absent keys and charges a repeated key only once", async () => {
  const result = await run(`
    const key = "x".repeat(2097151);
    store(key, undefined);
    store(key, undefined);
    try { store("", undefined) } catch (e) { return [e.name, e.message] }
  `)
  expect(result.value).toEqual(["RangeError", expect.stringContaining("pending")])
  expect(result.writes).toHaveLength(1)
})

test("all recoverable subsets of parallel script saves fit, even without a sibling's delete", async () => {
  const snapshot: [string, string][] = [["base", JSON.stringify("x".repeat(225000))]]
  const results = await Promise.all([
    `store("base", undefined)`,
    `store("a", "x".repeat(220000))`,
    `store("b", "x".repeat(220000))`,
    `store("a", "x".repeat(210000))`,
    `store("c", "x".repeat(220000))`,
    `store("d", "x".repeat(220000)); store("other", 1)`,
    `store("e", "x".repeat(163558))`,
  ].map(source => run(source, snapshot)))
  const reserve = makeStorageReservation(snapshot)
  const accepted = results.map(result => result.writes).filter(reserve)
  expect(accepted.map(writes => writes.map(([key]) => key))).toEqual([["base"], ["a"], ["b"], ["a"], ["c"], ["e"]])
  for (let mask = 0; mask < 2 ** accepted.length; mask++) {
    const state = new Map(snapshot)
    for (const [index, writes] of accepted.entries()) {
      if (!(mask & (1 << index))) continue
      for (const [key, json] of writes) {
        if (json === undefined) state.delete(key)
        else state.set(key, json)
      }
    }
    let chars = 0
    for (const [key, json] of state) chars += key.length + json.length
    expect(chars).toBeLessThanOrEqual(1048576)
  }
})

test("a script can spend space it frees itself, but a sibling cannot restore that space", () => {
  const json = JSON.stringify("x".repeat(262141))
  const reserve = makeStorageReservation(["a", "b", "c", "d"].map(key => [key, json] as const))
  expect(reserve([["a"], ["z", json]])).toBe(true)
  expect(reserve([["a", "1"]])).toBe(false)
  expect(reserve([["c"]])).toBe(true)
})
