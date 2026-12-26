import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Runtime } from "psychoscript/effect"
import type { ToolStateChanges } from "../../../../../../src/infra/substrate/session-content-schema.js"
import { makeScriptVariables } from "../../../../../../src/orchestration/modules/code-mode/script/variables.js"
import { scriptRuntime } from "../../../../../helpers/code-mode-script.js"

const LIMIT = 1024 * 1024

/** Runs scripts one after another, each over the entries that the one before left. */
function branch() {
  const entries = new Map<string, string>()
  const runtime = scriptRuntime({ descriptors: [], call: () => Effect.die("no tools"), maxLogBytes: 1_000, maxTextBytes: 0 })
  const save = (changes: ToolStateChanges): void => {
    for (const [key, value] of changes) {
      if (value === undefined) entries.delete(key)
      else entries.set(key, value)
    }
  }
  return {
    entries,
    /** Runs a script of a build that had none of the host globals. */
    async runOlder(source: string) {
      const variables = makeScriptVariables(new Map(entries), [])
      await Effect.runPromise(Effect.gen(function* () {
        const opened = yield* variables.start(Runtime.make({ typescript: true }), { source })
        if (opened.refused !== undefined) throw new Error("no test of this fixture uses a dropped variable")
        const outcome = yield* opened.program.run()
        if (outcome.ok === "suspended") throw new Error("no test of this fixture suspends its script")
        save((yield* variables.save(opened.session, outcome, LIMIT)).saved?.changes ?? [])
      }))
    },
    async run(source: string) {
      const result = await Effect.runPromise(runtime.execute(source, [...entries]))
      save(result.writes ?? [])
      return { ...result, text: result.ok ? JSON.stringify(result.value) : [result.error.message, ...result.error.suggestions ?? []].join("\n"), notes: result.notes ?? [] }
    },
    chars: () => [...entries].reduce((sum, [key, value]) => sum + key.length + value.length, 0),
  }
}

/** Source text that declares `name` with a value that takes about `chars` stored characters. */
function noise(name: string, chars: number, seed: number): string {
  return `const ${name} = (() => { let x = ${seed}, out = ""; while (out.length < ${chars}) { x = (x * 48271) % 2147483647; out += String.fromCharCode(33 + x % 64 + (x % 64 > 0 ? 1 : 0)) } return out })()`
}

describe("saved script variables", () => {
  test("a script with no variable saves nothing, and an unknown name lists the saved ones within a bound", async () => {
    const chat = branch()
    expect(await chat.run("store('n', 1); return [1].map((x) => x + 1)")).toMatchObject({ ok: true, writes: [["n", "1"]] })
    expect((await chat.run("return missing")).text).not.toContain("Saved variables")
    await chat.run("const first = 1; let second = 2")
    expect((await chat.run("return missing")).text).toEndWith("Saved variables: first, second.")
    await chat.run(Array.from({ length: 300 }, (_, index) => `const generated${index} = ${index}`).join("\n"))
    const { text } = await chat.run("return missing")
    expect(text).toMatch(/Saved variables: first, second, .*, and \d+ more\.$/)
    expect(text.length).toBeLessThan(1_200)
  })

  test("over the limit, the least recently used variables go first, by name, and the rest stays", async () => {
    const chat = branch()
    await chat.run(`const helper = () => "kept"; ${noise("oldest", 300_000, 1)}`)
    await chat.run(noise("middle", 300_000, 2))
    await chat.run(noise("newest", 300_000, 3))
    await chat.run("helper(); oldest.length")
    const over = await chat.run(noise("latest", 300_000, 4))
    expect(over.notes).toEqual([`Variables not saved for later scripts: middle. Reason: the saved variables of a session share a limit of ${LIMIT} stored characters with store().`])
    expect(over.variables?.dropped).toEqual([{ reason: "limit", names: 1, characters: expect.any(Number) }])
    expect(chat.chars()).toBeLessThanOrEqual(LIMIT)
    expect((await chat.run("return middle.length")).text).toStartWith("The script did not start, because it uses 'middle', which was not saved: the saved variables of a session share a limit")
    expect((await chat.run("return [helper(), oldest.length, newest.length, latest.length, typeof middle]")).text).toBe('["kept",300000,300000,300000,"undefined"]')
  })

  test("a variable that can never fit goes alone, not the older ones", async () => {
    const chat = branch()
    await chat.run(`const helper = () => "kept"; ${noise("older", 200_000, 1)}`)
    expect((await chat.run(noise("huge", 2_000_000, 2))).notes).toEqual([expect.stringContaining("later scripts: huge. Reason")])
    expect((await chat.run("return [helper(), older.length]")).text).toBe('["kept",200000]')
  })

  test("variables give way to store() data, and none is kept when it leaves no room", async () => {
    const chat = branch()
    await chat.run(`${noise("big", 400_000, 1)}; const small = 1`)
    const fill = (keys: string) => `for (const key of ${keys}) store(key, "x".repeat(262_100))`
    expect((await chat.run(fill('["a", "b", "c"]'))).notes).toEqual([expect.stringContaining("later scripts: big. Reason")])
    const full = await chat.run(`store("d", "x".repeat(262_130)); store("e", "x".repeat(20)); return small`)
    expect(full).toMatchObject({ ok: true, value: 1, notes: [expect.stringContaining("later scripts: small. Reason")] })
    expect(chat.entries.size).toBe(5)
    expect((await chat.run("return [load('d').length, typeof small]")).text).toBe('[262130,"undefined"]')
    expect((await chat.run("return small")).text).toContain("Unknown identifier 'small'")
  })

  test("ends the session when a secret cannot be dropped by name, and leaves no entry with it", async () => {
    const chat = branch()
    await chat.run("const plain = 1")
    const changed = await chat.run(`Array.prototype.header = "Bearer " + "a".repeat(30); return plain`)
    expect(changed).toMatchObject({ ok: true, value: 1, notes: [expect.stringContaining("later scripts: plain. Reason: a variable that holds a recognized secret is never saved")] })
    expect((await chat.run("return plain")).text).toStartWith("The script did not start, because it uses 'plain'")
    expect((await chat.run("const plain = [].header; return typeof plain")).text).toBe('"undefined"')
  })

  test("a variable whose name is a host global now gives way to it, and is named once", async () => {
    const chat = branch()
    await chat.runOlder("const agent = 1; let llm = 2; function fetch() { return 'mine' } const Bun = [3]; const kept = 'kept'; const viaSaved = () => typeof fetch; const shares = { Bun }")
    const first = await chat.run("return [kept, typeof agent, typeof llm, typeof Bun.file, viaSaved(), shares.Bun[0]]")
    expect(first.text).toBe('["kept","function","function","function","function",3]')
    expect(first.logs).toEqual(["Variables of earlier scripts were discarded, because their names are functions of Code Mode now: agent, llm, Bun, fetch."])
    const next = await chat.run("fetch = 1; return [kept, typeof fetch]")
    expect(next).toMatchObject({ text: '["kept","number"]', notes: [] })
    expect(next.logs).toBeUndefined()
    const last = await chat.run("try { await fetch('/relative') } catch (error) { return [error.message, viaSaved()] }")
    expect(last.text).toBe('["fetch needs an absolute http or https URL.","function"]')
    expect(last.logs).toBeUndefined()
    expect((await chat.run("return missing")).text).toEndWith("Saved variables: kept, viaSaved, shares.")
    expect((await chat.run("const fetch = 1")).text).toContain("it is a host global")
  })

  test("a variable with the name of a host global that a changed built-in shares ends the session, which names the other variables", async () => {
    const chat = branch()
    await chat.runOlder("const fetch = { mine: 1 }; Array.prototype.pinned = fetch; const other = 1")
    const first = await chat.run("return [typeof fetch, [].pinned]")
    expect(first).toMatchObject({ value: ["function", null], notes: [expect.stringContaining("Variables of earlier scripts are lost: other.")] })
    expect((await chat.run("return other")).text).toStartWith("The script did not start, because it uses 'other'")
  })

  test("a dropped variable whose name is a host global now never stops a script", async () => {
    const chat = branch()
    await chat.runOlder("const fetch = 'Bearer ' + 'a'.repeat(30); const other = 'Bearer ' + 'b'.repeat(30); const kept = 1")
    const first = await chat.run("return [await fetch('/relative').catch((error) => error.name), kept]")
    expect(first).toMatchObject({ text: '["TypeError",1]', logs: ["Variables of earlier scripts were discarded, because their names are functions of Code Mode now: fetch."] })
    expect((await chat.run("return typeof fetch")).logs).toBeUndefined()
    expect((await chat.run("return other")).text).toStartWith("The script did not start, because it uses 'other'")
  })

  test("a value on the global object is a variable of later scripts, listed by its own name", async () => {
    const chat = branch()
    expect((await chat.run("globalThis.edit = async (path, pairs) => pairs.length + items.length; globalThis.items = [1, 2]; return items.length")).text).toBe("2")
    expect((await chat.run("items.push(3); return [items.length, await edit('p', [1]), globalThis.items.length]")).text).toBe("[3,4,3]")
    expect((await chat.run("const other = 1; return missing")).text).toEndWith("Saved variables: other, edit, items.")
    // A declaration hides the property, and the global object keeps its own value.
    expect((await chat.run("const items = 'mine'; return [items, globalThis.items.length]")).text).toBe('["mine",3]')
    expect((await chat.run("return missing")).text).toEndWith("Saved variables: other, items, edit.")
    expect((await chat.run("undeclared = 1")).text).toContain("Unknown identifier 'undeclared'")
  })

  test("a global object that no script fills is not a variable, and a host global keeps its name", async () => {
    const chat = branch()
    expect(await chat.run("return typeof globalThis")).toEqual({ ok: true, value: "object", text: '"object"', notes: [] })
    await chat.run("globalThis.gone = 1; delete globalThis.gone")
    expect(chat.entries.size).toBe(0)
    await chat.run("const kept = 1; globalThis.fetch = () => 'mine'")
    const next = await chat.run("return [globalThis.fetch(), fetch === globalThis.fetch, missing]")
    expect(next.text).toEndWith("Saved variables: kept.")
    expect((await chat.run("return [globalThis.fetch(), fetch === globalThis.fetch]"))).toMatchObject({ text: '["mine",false]', notes: [] })
    expect((await chat.run("return 1")).logs).toBeUndefined()
    expect((await chat.run("globalThis.fetch = 'Bearer ' + 'a'.repeat(30)")).notes).toEqual([expect.stringContaining("later scripts: fetch. Reason")])
    expect(await chat.run("return [kept, typeof fetch]")).toEqual({ ok: true, value: [1, "function"], text: '[1,"function"]', notes: [], writes: expect.anything(), variables: expect.anything() })
  })

  test("a secret on the global object goes alone, by name, until a script assigns it again", async () => {
    const chat = branch()
    const first = await chat.run(`const shared = { v: 1 }; const lost = "Bearer " + "b".repeat(30)
      globalThis.token = "Bearer " + "a".repeat(30); globalThis.nested = { deep: [token] }; globalThis.pair = shared
      globalThis.helper = () => 'helps'; globalThis.reader = () => lost.length`)
    expect(first.notes).toEqual(["Variables not saved for later scripts: lost, token, nested. Reason: a variable that holds a recognized secret is never saved."])
    expect([...chat.entries.values()].map((value) => Buffer.from(Bun.zstdDecompressSync(Buffer.from(value, "base64"))).toString()).join("\n")).not.toMatch(/a{30}|b{30}/)
    expect((await chat.run("return token")).text).toStartWith("The script did not start, because it uses 'token', which was not saved: a variable that holds a recognized secret")
    // A function on the global object that reads a dropped variable is refused, and the values beside it are not.
    expect((await chat.run("return reader()")).text).toStartWith("The script did not start, because it uses 'lost'")
    expect((await chat.run("return [helper(), pair === shared, typeof globalThis.token, Object.keys(globalThis)]")).text).toBe('["helps",true,"undefined",["pair","helper","reader"]]')
    // A variable that was dropped hides the property of its name, so only a declaration gives it a value.
    expect((await chat.run("globalThis.lost = 'new'; return lost")).text).toStartWith("The script did not start, because it uses 'lost'")
    expect((await chat.run("return globalThis.token == null && token")).text).toStartWith("The script did not start, because it uses 'token'")
    expect(await chat.run("globalThis.token = 'fine'; return token")).toMatchObject({ value: "fine", notes: [] })
    expect((await chat.run("return token")).text).toBe('"fine"')
  })

  test("a secret in the name of a property reaches no entry and no note", async () => {
    const chat = branch()
    const { notes } = await chat.run("globalThis['Bearer ' + 'a'.repeat(30)] = 1; globalThis.helper = () => 'helps'")
    expect(notes).toEqual([expect.stringContaining("recognized secret")])
    expect([...notes, ...[...chat.entries.values()].map((value) => Buffer.from(Bun.zstdDecompressSync(Buffer.from(value, "base64"))).toString())].join("\n")).not.toMatch(/a{30}/)
    expect((await chat.run("return helper()")).text).toBe('"helps"')
  })

  test("over the limit, the values on the global object go one by one, and keep the order of use", async () => {
    const chat = branch()
    const put = (name: string, chars: number, seed: number) => `${noise(`make${name}`, 1, 1)}; globalThis.${name} = (() => { ${noise("made", chars, seed)}; return made })()`
    const huge = await chat.run(`globalThis.helper = () => 'helps'; ${put("huge", 2_000_000, 1)}`)
    expect(huge.notes).toEqual([expect.stringContaining("later scripts: huge. Reason: the saved variables of a session share a limit")])
    await chat.run(put("big", 300_000, 2))
    await chat.run(noise("middle", 300_000, 3))
    await chat.run(noise("newest", 300_000, 4))
    // A script that only starts with the global object does not use it.
    expect((await chat.run(noise("latest", 300_000, 5))).notes).toEqual([expect.stringContaining("later scripts: big. Reason")])
    expect(chat.chars()).toBeLessThanOrEqual(LIMIT)
    expect((await chat.run("return big")).text).toStartWith("The script did not start, because it uses 'big'")
    expect((await chat.run("return [helper(), middle.length, newest.length, latest.length]")).text).toBe('["helps",300000,300000,300000]')
  })

  test("a global object that cannot change ends the session when a value must go, and stays otherwise", async () => {
    for (const lock of ["Object.freeze(globalThis)", "Object.defineProperty(globalThis, 'token', { configurable: false })"]) {
      const chat = branch()
      const ended = await chat.run(`const plain = 1; globalThis.token = "Bearer " + "a".repeat(30); ${lock}; return plain`)
      expect(ended).toMatchObject({ ok: true, value: 1, notes: [expect.stringContaining("later scripts: plain, token. Reason: a variable that holds a recognized secret is never saved")] })
      expect(chat.entries.size).toBe(1)
      expect((await chat.run("globalThis.token = 'fine'; return typeof globalThis")).text).toBe('"object"')
      expect((await chat.run("return token")).text).toBe('"fine"')
    }
    const chat = branch()
    await chat.run("globalThis.items = [1]; Object.freeze(globalThis)")
    expect((await chat.run("items.push(2); return items.length")).text).toBe("2")
    expect((await chat.run("return items.length")).text).toBe("2")
  })

  test("a changed built-in that holds the global object keeps its values listed", async () => {
    const chat = branch()
    await chat.run("globalThis.items = [1]; Array.prototype.pinned = globalThis")
    expect((await chat.run("return missing")).text).toEndWith("Saved variables: items.")
    expect((await chat.run("return [items.length, [].pinned === globalThis]")).text).toBe("[1,true]")
  })

  test("a chat of an older build gains the global object, and keeps its own variable of that name when it can be one", async () => {
    const plain = branch()
    await plain.runOlder("const kept = 1")
    expect((await plain.run("globalThis.items = [kept]; return items")).text).toBe("[1]")
    expect((await plain.run("return [kept, items]")).text).toBe("[1,[1]]")
    const own = branch()
    await own.runOlder("const globalThis = { items: [1] }; const kept = 1")
    expect((await own.run("return missing")).text).toEndWith("Saved variables: kept, items.")
    expect((await own.run("return [items, kept]")).text).toBe("[[1],1]")
    // The engine takes no other value as its global object, so the session is lost once, by name.
    const other = branch()
    await other.runOlder("const globalThis = [1]; const kept = 1")
    expect((await other.run("return typeof missing")).notes).toEqual([expect.stringContaining("Variables of earlier scripts are lost: kept.")])
    expect((await other.run("globalThis.items = 1; return items")).text).toBe("1")
  })

  test("remembers a bounded number of dropped names, and never lets a forgotten one read as undefined", async () => {
    const chat = branch()
    const secrets = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `const ${prefix}${index} = "Bearer " + "a".repeat(30)`).join("\n")
    await chat.run(`${secrets("first", 300)}\nconst plain = 1`)
    expect((await chat.run("return plain")).text).toBe("1")
    // The engine cannot remove a name, so a session with too many dropped ones ends.
    const ended = await chat.run(secrets("second", 300))
    expect(ended.notes.at(-1)).toContain("later scripts: plain. Reason")
    expect((await chat.run("return second299")).text).toContain("recognized secret")
    expect((await chat.run("return first0")).text).toContain("Unknown identifier 'first0'")
    expect((await chat.run("const again = 1; return again")).notes).toEqual([])
    expect((await chat.run("return again")).text).toBe("1")
  })
})
